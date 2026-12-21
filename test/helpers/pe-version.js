export function buildSyntheticPeWithVersion({ productVersion = null, fileVersion = null } = {}) {
  const align4 = (n) => (n + 3) & ~3;
  const makeBlock = (key, valueBuf, type, children = []) => {
    const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
    const headerLen = align4(6 + keyBuf.length);
    const valLenBytes = valueBuf ? valueBuf.length : 0;
    const valLenField = type === 1 && valueBuf ? Math.floor(valueBuf.length / 2) : valLenBytes;
    const valEnd = align4(headerLen + valLenBytes);
    const childParts = [];
    for (const ch of children) {
      childParts.push(ch);
      const pad = align4(ch.length) - ch.length;
      if (pad > 0) childParts.push(Buffer.alloc(pad));
    }
    const childrenBuf = Buffer.concat(childParts);
    const totalLen = valEnd + childrenBuf.length;
    const out = Buffer.alloc(totalLen);
    out.writeUInt16LE(totalLen, 0);
    out.writeUInt16LE(valLenField, 2);
    out.writeUInt16LE(type, 4);
    keyBuf.copy(out, 6);
    if (valueBuf) valueBuf.copy(out, headerLen);
    childrenBuf.copy(out, valEnd);
    return out;
  };

  const strNodes = [];
  if (productVersion) strNodes.push(makeBlock('ProductVersion', Buffer.from(`${productVersion}\0`, 'utf16le'), 1));
  if (fileVersion) strNodes.push(makeBlock('FileVersion', Buffer.from(`${fileVersion}\0`, 'utf16le'), 1));
  const strTable = makeBlock('040904b0', null, 1, strNodes);
  const strFileInfo = makeBlock('StringFileInfo', null, 1, [strTable]);
  const ffi = Buffer.alloc(52);
  ffi.writeUInt32LE(0xfeef04bd, 0);
  const verResource = makeBlock('VS_VERSION_INFO', ffi, 0, [strFileInfo]);

  // Build minimal PE32+ image with single `.rsrc` section at RVA 0x2000, raw offset 0x200
  const rsrcRva = 0x2000;
  const rsrcRaw = 0x200;
  // 3 resource directories (each 24 bytes: 16B hdr + 8B entry) + 16B data entry = 88 bytes -> align to 0x60
  const dir1Off = 0;
  const dir2Off = 24;
  const dir3Off = 48;
  const dataEntryOff = 72;
  const verDataOff = 96;
  const rsrcBuf = Buffer.alloc(verDataOff + verResource.length);
  // Level 1: RT_VERSION (16) -> subdir dir2Off
  rsrcBuf.writeUInt16LE(1, dir1Off + 14);
  rsrcBuf.writeUInt32LE(16, dir1Off + 16);
  rsrcBuf.writeUInt32LE((0x80000000 | dir2Off) >>> 0, dir1Off + 20);
  // Level 2: ID 1 -> subdir dir3Off
  rsrcBuf.writeUInt16LE(1, dir2Off + 14);
  rsrcBuf.writeUInt32LE(1, dir2Off + 16);
  rsrcBuf.writeUInt32LE((0x80000000 | dir3Off) >>> 0, dir2Off + 20);
  // Level 3: Lang 0x0409 -> dataEntryOff
  rsrcBuf.writeUInt16LE(1, dir3Off + 14);
  rsrcBuf.writeUInt32LE(0x0409, dir3Off + 16);
  rsrcBuf.writeUInt32LE(dataEntryOff, dir3Off + 20);
  // Data entry
  rsrcBuf.writeUInt32LE(rsrcRva + verDataOff, dataEntryOff);
  rsrcBuf.writeUInt32LE(verResource.length, dataEntryOff + 4);
  verResource.copy(rsrcBuf, verDataOff);

  const peBuf = Buffer.alloc(rsrcRaw + rsrcBuf.length);
  // DOS header
  peBuf[0] = 0x4d;
  peBuf[1] = 0x5a;
  const peOffset = 0x80;
  peBuf.writeUInt32LE(peOffset, 0x3c);
  // PE signature + COFF header
  peBuf.write('PE\0\0', peOffset, 'latin1');
  peBuf.writeUInt16LE(0xaa64, peOffset + 4); // ARM64
  peBuf.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  const optSize = 0xf0;
  peBuf.writeUInt16LE(optSize, peOffset + 20);
  // Optional header PE32+
  const optOffset = peOffset + 24;
  peBuf.writeUInt16LE(0x020b, optOffset);
  peBuf.writeUInt32LE(16, optOffset + 108); // NumberOfRvaAndSizes
  // DataDirectory[2] = Resource Directory
  peBuf.writeUInt32LE(rsrcRva, optOffset + 112 + 16);
  peBuf.writeUInt32LE(rsrcBuf.length, optOffset + 112 + 20);
  // Section header `.rsrc`
  const secOffset = optOffset + optSize;
  peBuf.write('.rsrc\0\0\0', secOffset, 'latin1');
  peBuf.writeUInt32LE(rsrcBuf.length, secOffset + 8);
  peBuf.writeUInt32LE(rsrcRva, secOffset + 12);
  peBuf.writeUInt32LE(rsrcBuf.length, secOffset + 16);
  peBuf.writeUInt32LE(rsrcRaw, secOffset + 20);
  rsrcBuf.copy(peBuf, rsrcRaw);
  return peBuf;
}
