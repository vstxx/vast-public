import { crc32, deflateRawSync } from 'node:zlib'

// Fixture writer for the ZIP32 layout used by Vast before the Rust helper.
// An entry list deliberately allows malformed archives for rejection tests.
export function legacyVastBackup(entries: Array<{ path: string; data: string | Uint8Array }>, withDescriptors = false): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path)
    const bytes = Buffer.from(entry.data)
    const compressed = withDescriptors ? bytes : deflateRawSync(bytes)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(withDescriptors ? 0x0808 : 0x0800, 6)
    header.writeUInt16LE(withDescriptors ? 0 : 8, 8)
    header.writeUInt32LE(crc32(bytes), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(bytes.length, 22)
    header.writeUInt16LE(name.length, 26)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt16LE(20, 4)
    header.copy(directory, 6, 4, 28)
    directory.writeUInt32LE(offset, 42)
    const descriptor = withDescriptors ? Buffer.alloc(16) : Buffer.alloc(0)
    if (withDescriptors) {
      descriptor.writeUInt32LE(0x08074b50)
      header.copy(descriptor, 4, 14, 26)
      header.fill(0, 14, 26)
    }
    locals.push(header, name, compressed, descriptor)
    central.push(directory, name)
    offset += header.length + name.length + compressed.length + descriptor.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.reduce((size, bytes) => size + bytes.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...central, end])
}
