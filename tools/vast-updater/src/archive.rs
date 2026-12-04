//! Reads the application archive that electron-builder stores, uncompressed,
//! inside its NSIS installer (`app-64.7z`).

use crate::common::{Result, fail, safe_relative};
use rayon::prelude::*;
use sevenz_turbo::{Archive, BlockDecoder, Password};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

const SIGNATURE: [u8; 6] = [b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C];
const MAX_ENTRIES: usize = 100_000;
const MAX_UNPACKED: u64 = 8 * 1024 * 1024 * 1024;

/// A bounded view of the archive inside the installer file.
struct Window {
    file: File,
    start: u64,
    len: u64,
    pos: u64,
}

impl Read for Window {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let left = self.len.saturating_sub(self.pos);
        let wanted = (buffer.len() as u64).min(left) as usize;
        if wanted == 0 {
            return Ok(0);
        }
        self.file.seek(SeekFrom::Start(self.start + self.pos))?;
        let read = self.file.read(&mut buffer[..wanted])?;
        self.pos += read as u64;
        Ok(read)
    }
}

impl Seek for Window {
    fn seek(&mut self, target: SeekFrom) -> io::Result<u64> {
        let next = match target {
            SeekFrom::Start(value) => value as i128,
            SeekFrom::Current(value) => self.pos as i128 + value as i128,
            SeekFrom::End(value) => self.len as i128 + value as i128,
        };
        if next < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Seek before the archive start."));
        }
        self.pos = next as u64;
        Ok(self.pos)
    }
}

#[derive(Debug, Clone)]
pub struct Entry {
    /// Relative path with `\` separators.
    pub path: PathBuf,
    pub size: u64,
    pub crc: u32,
    pub directory: bool,
}

pub struct Payload {
    installer: PathBuf,
    start: u64,
    len: u64,
    archive: Archive,
    pub entries: Vec<Entry>,
}

/// Every start header candidate whose CRC and next-header bounds are valid.
fn candidates(installer: &Path) -> Result<Vec<(u64, u64)>> {
    let data = std::fs::read(installer)?;
    let mut found = Vec::new();
    let mut offset = 0;
    while let Some(position) = data[offset..].windows(SIGNATURE.len()).position(|window| window == SIGNATURE) {
        let start = offset + position;
        offset = start + 1;
        if start + 32 > data.len() {
            break;
        }
        let stored = u32::from_le_bytes(data[start + 8..start + 12].try_into().unwrap());
        if crc32fast::hash(&data[start + 12..start + 32]) != stored {
            continue;
        }
        let next_offset = u64::from_le_bytes(data[start + 12..start + 20].try_into().unwrap());
        let next_size = u64::from_le_bytes(data[start + 20..start + 28].try_into().unwrap());
        let Some(total) = next_offset.checked_add(next_size).and_then(|value| value.checked_add(32)) else { continue };
        if (start as u64).checked_add(total).is_some_and(|end| end <= data.len() as u64) {
            found.push((start as u64, total));
        }
    }
    Ok(found)
}

impl Payload {
    pub fn open(installer: &Path) -> Result<Self> {
        let mut last = None;
        for (start, len) in candidates(installer)? {
            let mut window = BufReader::new(Window { file: File::open(installer)?, start, len, pos: 0 });
            match Archive::read(&mut window, &Password::empty()) {
                Ok(archive) => return Self::from_archive(installer, start, len, archive),
                Err(error) => last = Some(error.to_string()),
            }
        }
        Err(fail(match last {
            Some(error) => format!("The installer's application archive could not be read: {error}"),
            None => "The installer does not contain an application archive.".to_string(),
        }))
    }

    fn from_archive(installer: &Path, start: u64, len: u64, archive: Archive) -> Result<Self> {
        if archive.files.len() > MAX_ENTRIES {
            return Err(fail("The installer archive has too many entries."));
        }
        let mut entries = Vec::with_capacity(archive.files.len());
        let mut seen = HashSet::new();
        let mut total = 0u64;
        for file in &archive.files {
            let path = safe_relative(file.name()).ok_or_else(|| fail(format!("Unsafe path in the installer archive: {}", file.name())))?;
            if !seen.insert(crate::common::relative_key(&path)) {
                return Err(fail(format!("Duplicate path in the installer archive: {}", file.name())));
            }
            if file.is_anti_item() {
                return Err(fail("The installer archive contains deletion entries."));
            }
            total = total.saturating_add(file.size());
            entries.push(Entry {
                path,
                size: file.size(),
                crc: if file.has_crc { file.crc as u32 } else { 0 },
                directory: file.is_directory(),
            });
            if !file.is_directory() && file.size() > 0 && !file.has_crc {
                return Err(fail(format!("The installer archive has no checksum for {}.", file.name())));
            }
        }
        if total > MAX_UNPACKED {
            return Err(fail("The installer archive is unexpectedly large."));
        }
        Ok(Self { installer: installer.to_path_buf(), start, len, archive, entries })
    }

    pub fn entry(&self, relative: &Path) -> Option<&Entry> {
        let key = crate::common::relative_key(relative);
        self.entries.iter().find(|entry| crate::common::relative_key(&entry.path) == key)
    }

    /// Decodes the selected files to `destination(entry)`, checking each CRC.
    /// Blocks are independent, so they decode on the rayon pool in parallel.
    pub fn extract(
        &self,
        wanted: &HashSet<String>,
        destination: &(dyn Fn(&Entry) -> PathBuf + Sync),
        cancel: &AtomicBool,
    ) -> Result<u64> {
        let mut blocks: Vec<usize> = Vec::new();
        for (index, file) in self.archive.files.iter().enumerate() {
            let selected = safe_relative(file.name()).is_some_and(|path| wanted.contains(&crate::common::relative_key(&path)));
            if !selected || file.is_directory() {
                continue;
            }
            if file.has_stream() {
                let block = self.archive.stream_map.file_block_index[index]
                    .ok_or_else(|| fail(format!("The installer archive has no data block for {}.", file.name())))?;
                if !blocks.contains(&block) {
                    blocks.push(block);
                }
            } else {
                // Empty files have no stream; create them directly.
                let entry = Entry { path: safe_relative(file.name()).unwrap(), size: 0, crc: 0, directory: false };
                let target = destination(&entry);
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                File::create(&target)?.sync_all()?;
            }
        }
        // The largest blocks bound the total time; start them first.
        blocks.sort_by_key(|&block| std::cmp::Reverse(self.archive.blocks[block].get_unpack_size()));
        let written: Vec<Result<u64>> = blocks
            .par_iter()
            .map(|&block| -> Result<u64> {
                if cancel.load(Ordering::Relaxed) {
                    return Err(fail("Cancelled."));
                }
                let mut source = BufReader::with_capacity(1 << 20, Window { file: File::open(&self.installer)?, start: self.start, len: self.len, pos: 0 });
                let mut bytes = 0u64;
                let mut failure: Option<String> = None;
                BlockDecoder::new(1, block, &self.archive, &Password::empty(), &mut source)
                    .for_each_entries(&mut |file, reader| {
                        let Some(path) = safe_relative(file.name()) else { return Ok(true) };
                        if file.is_directory() || !wanted.contains(&crate::common::relative_key(&path)) {
                            io::copy(reader, &mut io::sink())?;
                            return Ok(true);
                        }
                        let entry = Entry { path, size: file.size(), crc: file.crc as u32, directory: false };
                        let target = destination(&entry);
                        if let Some(parent) = target.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        let mut hasher = crc32fast::Hasher::new();
                        let mut output = BufWriter::with_capacity(1 << 20, File::create(&target)?);
                        let mut buffer = vec![0u8; 1 << 20];
                        let mut size = 0u64;
                        loop {
                            if cancel.load(Ordering::Relaxed) {
                                failure = Some("Cancelled.".into());
                                return Ok(false);
                            }
                            let read = reader.read(&mut buffer)?;
                            if read == 0 {
                                break;
                            }
                            hasher.update(&buffer[..read]);
                            output.write_all(&buffer[..read])?;
                            size += read as u64;
                        }
                        output.into_inner().map_err(|error| error.into_error())?.sync_all()?;
                        if size != entry.size || (entry.size > 0 && hasher.finalize() != entry.crc) {
                            failure = Some(format!("Decoded file failed its checksum: {}", entry.path.display()));
                            return Ok(false);
                        }
                        bytes += size;
                        Ok(true)
                    })
                    .map_err(|error| fail(format!("Could not decode the installer archive: {error}")))?;
                match failure {
                    Some(message) => Err(fail(message)),
                    None => Ok(bytes),
                }
            })
            .collect();
        let mut total = 0;
        for result in written {
            total += result?;
        }
        Ok(total)
    }

    /// Reads one small file from the archive into memory.
    pub fn read_small(&self, relative: &Path, limit: u64) -> Result<Option<Vec<u8>>> {
        let Some(entry) = self.entry(relative) else { return Ok(None) };
        if entry.directory || entry.size > limit {
            return Ok(None);
        }
        let directory = tempdir()?;
        let key = crate::common::relative_key(&entry.path);
        let target = directory.join("entry");
        let wanted = HashSet::from([key]);
        let result = self
            .extract(&wanted, &|_| target.clone(), &AtomicBool::new(false))
            .and_then(|_| Ok(std::fs::read(&target)?));
        let _ = std::fs::remove_dir_all(&directory);
        result.map(Some)
    }
}

fn tempdir() -> io::Result<PathBuf> {
    let base = std::env::temp_dir();
    for attempt in 0..100u32 {
        let path = base.join(format!("vast-updater-{}-{attempt}", std::process::id()));
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other("Could not create a temporary folder."))
}

/// CRC-32 of a file, streamed.
pub fn file_crc(path: &Path) -> io::Result<u32> {
    let mut file = File::open(path)?;
    let mut hasher = crc32fast::Hasher::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(hasher.finalize());
        }
        hasher.update(&buffer[..read]);
    }
}
