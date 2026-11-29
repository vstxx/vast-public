use crc32fast::Hasher;
use flate2::{Compression, Decompress, FlushDecompress, Status, write::DeflateEncoder};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{File, OpenOptions, metadata},
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};

pub const MAX_ARCHIVE: u64 = 512 * 1024 * 1024;
pub const MAX_ENTRY: u64 = 256 * 1024 * 1024;
pub const MAX_EXPANDED: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_ENTRIES: usize = 10_000;
pub const MAX_METADATA: u64 = 16 * 1024 * 1024;
pub const CHUNK: usize = 128 * 1024;
const MAX_RATIO: u64 = 250;
const LOCAL: u32 = 0x0403_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const END: u32 = 0x0605_4b50;
const UTF8: u16 = 0x0800;
const DATA_DESCRIPTOR: u16 = 0x0008;
const DESCRIPTOR_SIGNATURE: u32 = 0x0807_4b50;
const STORED: u16 = 0;
const DEFLATE: u16 = 8;

pub fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes(bytes[offset..offset + 2].try_into().unwrap())
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn set16(bytes: &mut [u8], offset: usize, value: u16) {
    bytes[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

fn set32(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

#[derive(Debug)]
pub struct Entry {
    pub name: String,
    flags: u16,
    method: u16,
    crc: u32,
    compressed: u32,
    pub size: u32,
    offset: u32,
    start: u64,
}

fn suspicious_ratio(size: u64, compressed: u64) -> bool {
    size > 1024 * 1024 && size > compressed * MAX_RATIO
}

// Old Vast releases included these cache files, which can legitimately exceed the ratio limit.
fn legacy_cache(name: &str) -> bool {
    name.strip_prefix("data/").is_some_and(|relative| {
        relative.split(['/', '\\']).any(|part| {
            matches!(
                part.to_ascii_lowercase().as_str(),
                "cache"
                    | "cachestorage"
                    | "code cache"
                    | "blob_storage"
                    | "gpucache"
                    | "dawncache"
                    | "dawngraphitecache"
                    | "dawnwebgpucache"
                    | "shadercache"
                    | "grshadercache"
                    | "media cache"
                    | "scriptcache"
                    | "crashpad"
                    | "crash reports"
                    | "logs"
                    | "updaterdownloads"
                    | "updaterlogs"
                    | "temp"
                    | "tmp"
            )
        })
    })
}

pub struct Archive {
    file: File,
    central_offset: u64,
    pub entries: Vec<Entry>,
}

impl Archive {
    pub fn open(path: &Path) -> io::Result<Self> {
        let selected = metadata(path)?;
        if !selected.is_file() || selected.len() > MAX_ARCHIVE {
            return Err(invalid("Vast backup archive is too large."));
        }
        let mut file = File::open(path)?;
        let metadata = file.metadata()?;
        let len = metadata.len();
        if !metadata.is_file() || len > MAX_ARCHIVE {
            return Err(invalid("Vast backup archive is too large."));
        }
        let tail_size = len.min(22 + u16::MAX as u64) as usize;
        let mut tail = vec![0; tail_size];
        file.seek(SeekFrom::End(-(tail_size as i64)))?;
        file.read_exact(&mut tail)?;
        let end = tail
            .windows(22)
            .enumerate()
            .rev()
            .find(|(index, bytes)| {
                u32_at(bytes, 0) == END && index + 22 + u16_at(bytes, 20) as usize == tail_size
            })
            .map(|(index, _)| index)
            .ok_or_else(|| invalid("Invalid Vast backup archive."))?;
        let directory_end = len - tail_size as u64 + end as u64;
        let count = u16_at(&tail, end + 10) as usize;
        let central_size = u32_at(&tail, end + 12) as u64;
        let central_offset = u32_at(&tail, end + 16) as u64;
        if count > MAX_ENTRIES {
            return Err(invalid("Vast backup contains too many files."));
        }
        if count == 0
            || u32_at(&tail, end + 4) != 0
            || u16_at(&tail, end + 8) as usize != count
            || central_size > MAX_METADATA
            || central_offset + central_size != directory_end
        {
            return Err(invalid("Invalid Vast backup central directory."));
        }
        let mut directory = vec![0; central_size as usize];
        file.seek(SeekFrom::Start(central_offset))?;
        file.read_exact(&mut directory)?;
        let mut entries = Vec::with_capacity(count);
        let mut cursor = 0;
        let mut expanded = 0;
        for _ in 0..count {
            let header = directory
                .get(cursor..cursor + 46)
                .filter(|bytes| u32_at(bytes, 0) == CENTRAL)
                .ok_or_else(|| invalid("Invalid Vast backup central directory."))?;
            let name_start = cursor + 46;
            let name_end = name_start + u16_at(header, 28) as usize;
            cursor = name_end + u16_at(header, 30) as usize + u16_at(header, 32) as usize;
            let name = directory
                .get(name_start..name_end)
                .filter(|name| cursor <= directory.len() && !name.is_empty())
                .ok_or_else(|| invalid("Duplicate or empty Vast backup entry."))?;
            let name = std::str::from_utf8(name)
                .map_err(|_| invalid("Vast backup entry name is not valid UTF-8."))?;
            let flags = u16_at(header, 8);
            let method = u16_at(header, 10);
            let compressed = u32_at(header, 20);
            let size = u32_at(header, 24);
            if flags & 1 != 0 {
                return Err(invalid(format!("Encrypted Vast backup entry: {name}")));
            }
            if flags & !(UTF8 | DATA_DESCRIPTOR | 0x0006) != 0 || u16_at(header, 34) != 0 {
                return Err(invalid(format!(
                    "Unsupported Vast backup ZIP flags: {name}"
                )));
            }
            if !matches!(method, STORED | DEFLATE) {
                return Err(invalid(format!(
                    "Unsupported Vast backup compression method: {name}"
                )));
            }
            if size as u64 > MAX_ENTRY {
                return Err(invalid(format!("Vast backup entry is too large: {name}")));
            }
            expanded += size as u64;
            if expanded > MAX_EXPANDED {
                return Err(invalid(
                    "Vast backup expands beyond the allowed total size.",
                ));
            }
            if suspicious_ratio(size as u64, compressed as u64) && !legacy_cache(name) {
                return Err(invalid(format!(
                    "Vast backup entry has a suspicious compression ratio: {name}"
                )));
            }
            entries.push(Entry {
                name: name.to_owned(),
                flags,
                method,
                crc: u32_at(header, 16),
                compressed,
                size,
                offset: u32_at(header, 42),
                start: 0,
            });
        }
        let mut names = HashSet::with_capacity(entries.len());
        for entry in &entries {
            if !names.insert(entry.name.as_str()) {
                return Err(invalid(format!(
                    "Duplicate or empty Vast backup entry: {}",
                    entry.name
                )));
            }
        }
        if cursor != directory.len() {
            return Err(invalid("Invalid Vast backup central directory bounds."));
        }
        Ok(Self {
            file,
            central_offset,
            entries,
        })
    }

    pub fn verify_local_headers(&mut self) -> io::Result<()> {
        let mut ranges = Vec::with_capacity(self.entries.len());
        let mut local_name = Vec::new();
        for entry in &mut self.entries {
            let offset = entry.offset as u64;
            if offset + 30 > self.central_offset {
                return Err(invalid("Invalid Vast backup local entry offset."));
            }
            self.file.seek(SeekFrom::Start(offset))?;
            let mut header = [0; 30];
            self.file.read_exact(&mut header)?;
            let name_length = u16_at(&header, 26) as usize;
            let start = offset + 30 + name_length as u64 + u16_at(&header, 28) as u64;
            let data_end = start + entry.compressed as u64;
            let has_descriptor = entry.flags & DATA_DESCRIPTOR != 0;
            let matches_metadata =
                |actual, expected| actual == expected || (has_descriptor && actual == 0);
            if data_end > self.central_offset
                || u32_at(&header, 0) != LOCAL
                || u16_at(&header, 6) != entry.flags
                || u16_at(&header, 8) != entry.method
                || !matches_metadata(u32_at(&header, 14), entry.crc)
                || !matches_metadata(u32_at(&header, 18), entry.compressed)
                || !matches_metadata(u32_at(&header, 22), entry.size)
                || name_length != entry.name.len()
                || (entry.method == STORED && entry.compressed != entry.size)
            {
                return Err(invalid(format!(
                    "Invalid Vast backup local entry: {}",
                    entry.name
                )));
            }
            local_name.resize(name_length, 0);
            self.file.read_exact(&mut local_name)?;
            if local_name != entry.name.as_bytes() {
                return Err(invalid(format!(
                    "Invalid Vast backup local entry name: {}",
                    entry.name
                )));
            }
            entry.start = start;
            let end = if has_descriptor {
                verify_descriptor(&mut self.file, entry, data_end, self.central_offset)?
            } else {
                data_end
            };
            ranges.push((offset, end));
        }
        ranges.sort_unstable();
        if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
            return Err(invalid("Overlapping Vast backup entries."));
        }
        Ok(())
    }

    pub fn copy(
        &mut self,
        index: usize,
        mut output: impl Write,
        buffers: &mut Buffers,
        mut progress: impl FnMut(u64) -> io::Result<()>,
    ) -> io::Result<String> {
        let entry = &self.entries[index];
        self.file.seek(SeekFrom::Start(entry.start))?;
        let mut input = (&mut self.file).take(entry.compressed as u64);
        let mut digest = DigestState::default();
        if entry.method == STORED {
            loop {
                let count = input.read(&mut buffers.input)?;
                if count == 0 {
                    break;
                }
                let data = &buffers.input[..count];
                digest.update(data);
                output.write_all(data)?;
                progress(count as u64)?;
            }
        } else {
            let decoder = &mut buffers.decoder;
            decoder.reset(false);
            let mut available = 0;
            let mut consumed = 0;
            loop {
                if consumed == available {
                    consumed = 0;
                    available = input.read(&mut buffers.input)?;
                }
                let before_in = decoder.total_in();
                let before_out = decoder.total_out();
                let status = decoder
                    .decompress(
                        &buffers.input[consumed..available],
                        &mut buffers.output,
                        FlushDecompress::None,
                    )
                    .map_err(|_| invalid(format!("Invalid deflate data: {}", entry.name)))?;
                let used = (decoder.total_in() - before_in) as usize;
                let produced = (decoder.total_out() - before_out) as usize;
                consumed += used;
                if decoder.total_out() > entry.size as u64 {
                    return Err(invalid(format!(
                        "Vast backup entry size mismatch: {}",
                        entry.name
                    )));
                }
                let data = &buffers.output[..produced];
                digest.update(data);
                output.write_all(data)?;
                progress(produced as u64)?;
                if status == Status::StreamEnd {
                    if decoder.total_in() != entry.compressed as u64 {
                        return Err(invalid(format!(
                            "Vast backup compressed size mismatch: {}",
                            entry.name
                        )));
                    }
                    break;
                }
                if used == 0 && produced == 0 {
                    return Err(invalid(format!(
                        "Truncated Vast backup entry: {}",
                        entry.name
                    )));
                }
            }
        }
        output.flush()?;
        if digest.size != entry.size as u64 {
            return Err(invalid(format!(
                "Vast backup entry size mismatch: {}",
                entry.name
            )));
        }
        if digest.crc.finalize() != entry.crc {
            return Err(invalid(format!(
                "Vast backup entry CRC mismatch: {}",
                entry.name
            )));
        }
        Ok(format!("{:x}", digest.sha.finalize()))
    }
}

fn verify_descriptor(
    file: &mut File,
    entry: &Entry,
    after_data: u64,
    central_offset: u64,
) -> io::Result<u64> {
    // Some ZIP writers append CRC and lengths after the compressed data.
    // Read at most 16 bytes and accept both the signed and unsigned ZIP32 layouts.
    let size = (central_offset - after_data).min(16) as usize;
    if size >= 12 {
        let mut bytes = [0; 16];
        file.seek(SeekFrom::Start(after_data))?;
        file.read_exact(&mut bytes[..size])?;
        let matches = |offset| {
            u32_at(&bytes, offset) == entry.crc
                && u32_at(&bytes, offset + 4) == entry.compressed
                && u32_at(&bytes, offset + 8) == entry.size
        };
        if size == 16 && u32_at(&bytes, 0) == DESCRIPTOR_SIGNATURE && matches(4) {
            return Ok(after_data + 16);
        }
        if matches(0) {
            return Ok(after_data + 12);
        }
    }
    Err(invalid(format!(
        "Invalid Vast backup data descriptor: {}",
        entry.name
    )))
}

pub struct Buffers {
    input: Vec<u8>,
    output: Vec<u8>,
    decoder: Decompress,
}

impl Buffers {
    pub fn new() -> Self {
        Self {
            input: vec![0; CHUNK],
            output: vec![0; CHUNK],
            decoder: Decompress::new(false),
        }
    }
}

#[derive(Default)]
struct DigestState {
    size: u64,
    crc: Hasher,
    sha: Sha256,
}

impl DigestState {
    fn update(&mut self, data: &[u8]) {
        self.size += data.len() as u64;
        self.crc.update(data);
        self.sha.update(data);
    }
}

// Limit writes even during compression. The caller reserves the current entry's local header.
struct BoundedOutput<'a> {
    output: &'a mut BufWriter<File>,
    left: u64,
}

impl Write for BoundedOutput<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() as u64 > self.left {
            return Err(invalid(
                "Vast profile produces a backup archive larger than the import limit.",
            ));
        }
        let written = self.output.write(data)?;
        self.left -= written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

pub struct Writer {
    output: BufWriter<File>,
    entries: Vec<Entry>,
    input: Vec<u8>,
    expanded: u64,
}

impl Writer {
    pub fn new(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new().write(true).create_new(true).open(path)?;
        Ok(Self {
            output: BufWriter::with_capacity(CHUNK, file),
            entries: Vec::new(),
            input: vec![0; CHUNK],
            expanded: 0,
        })
    }

    pub fn add(
        &mut self,
        name: String,
        source: &mut (impl Read + Seek),
        size: u64,
        mut progress: impl FnMut(u64) -> io::Result<()>,
    ) -> io::Result<String> {
        if size > MAX_ENTRY
            || self.expanded + size > MAX_EXPANDED
            || self.entries.len() >= MAX_ENTRIES
        {
            return Err(invalid(
                "Vast profile exceeds the backup size or file count limit.",
            ));
        }
        if name.is_empty() || name.len() > u16::MAX as usize {
            return Err(invalid("Invalid Vast backup entry name length."));
        }
        let offset = self.output.stream_position()?;
        let start = offset + 30 + name.len() as u64;
        if start > MAX_ARCHIVE {
            return Err(invalid(
                "Vast profile produces a backup archive larger than the import limit.",
            ));
        }
        self.output.write_all(&[0; 30])?;
        self.output.write_all(name.as_bytes())?;

        let (mut digest, mut compressed) = self.compress(source, size, start, 0, &mut progress)?;
        if suspicious_ratio(size, compressed) {
            // A valid raw DEFLATE stream can begin with empty non-final stored blocks.
            // Keep very compressible profile data within the v1 reader's ratio limit.
            let padding = (size.div_ceil(MAX_RATIO) - compressed).div_ceil(5);
            self.output.seek(SeekFrom::Start(start))?;
            source.seek(SeekFrom::Start(0))?;
            let (second, padded) = self.compress(source, size, start, padding, |_| progress(0))?;
            if padded != compressed + padding * 5
                || digest.sha.finalize() != second.sha.clone().finalize()
            {
                return Err(invalid("A staged Vast backup file changed during export."));
            }
            digest = second;
            compressed = padded;
        }
        let end = start + compressed;
        let crc = digest.crc.finalize();
        let mut header = [0; 30];
        set32(&mut header, 0, LOCAL);
        set16(&mut header, 4, 20);
        set16(&mut header, 6, UTF8);
        set16(&mut header, 8, DEFLATE);
        set32(&mut header, 14, crc);
        set32(&mut header, 18, compressed as u32);
        set32(&mut header, 22, size as u32);
        set16(&mut header, 26, name.len() as u16);
        self.output.seek(SeekFrom::Start(offset))?;
        self.output.write_all(&header)?;
        self.output.seek(SeekFrom::Start(end))?;
        self.entries.push(Entry {
            name,
            flags: UTF8,
            method: DEFLATE,
            crc,
            compressed: compressed as u32,
            size: size as u32,
            offset: offset as u32,
            start,
        });
        self.expanded += size;
        Ok(format!("{:x}", digest.sha.finalize()))
    }

    fn compress(
        &mut self,
        source: &mut impl Read,
        size: u64,
        start: u64,
        empty_blocks: u64,
        mut progress: impl FnMut(u64) -> io::Result<()>,
    ) -> io::Result<(DigestState, u64)> {
        let capacity = MAX_ARCHIVE - start;
        let mut output = BoundedOutput {
            output: &mut self.output,
            left: capacity,
        };
        if empty_blocks != 0 {
            let blocks = [0, 0, 0, 255, 255].repeat(256);
            for _ in 0..empty_blocks / 256 {
                output.write_all(&blocks)?;
            }
            output.write_all(&blocks[..(empty_blocks % 256 * 5) as usize])?;
        }
        let mut encoder = DeflateEncoder::new(output, Compression::default());
        let mut digest = DigestState::default();
        loop {
            let count = source.read(&mut self.input)?;
            if count == 0 {
                break;
            }
            let data = &self.input[..count];
            digest.update(data);
            if digest.size > size {
                return Err(invalid("A staged Vast backup file grew during export."));
            }
            encoder.write_all(data)?;
            progress(count as u64)?;
        }
        if digest.size != size {
            return Err(invalid(
                "A staged Vast backup file changed size during export.",
            ));
        }
        let output = encoder.finish()?;
        Ok((digest, capacity - output.left))
    }

    pub fn finish(mut self) -> io::Result<()> {
        let offset = self.output.stream_position()?;
        let central_size: u64 = self
            .entries
            .iter()
            .map(|entry| 46 + entry.name.len() as u64)
            .sum();
        if central_size > MAX_METADATA || offset + central_size + 22 > MAX_ARCHIVE {
            return Err(invalid(
                "Vast profile produces a backup archive larger than the import limit.",
            ));
        }
        for entry in &self.entries {
            let mut header = [0; 46];
            set32(&mut header, 0, CENTRAL);
            set16(&mut header, 4, 20);
            set16(&mut header, 6, 20);
            set16(&mut header, 8, entry.flags);
            set16(&mut header, 10, entry.method);
            set32(&mut header, 16, entry.crc);
            set32(&mut header, 20, entry.compressed);
            set32(&mut header, 24, entry.size);
            set16(&mut header, 28, entry.name.len() as u16);
            set32(&mut header, 42, entry.offset);
            self.output.write_all(&header)?;
            self.output.write_all(entry.name.as_bytes())?;
        }
        let mut end = [0; 22];
        set32(&mut end, 0, END);
        set16(&mut end, 8, self.entries.len() as u16);
        set16(&mut end, 10, self.entries.len() as u16);
        set32(&mut end, 12, central_size as u32);
        set32(&mut end, 16, offset as u32);
        self.output.write_all(&end)?;
        self.output.flush()?;
        self.output.get_ref().sync_all()
    }
}
