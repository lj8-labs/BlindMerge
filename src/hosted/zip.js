// Minimal ZIP reader for GitHub Actions artefact downloads.
//
// A downloaded artefact is a ZIP archive. The hosted wall reader
// (hosted.js) needs exactly one thing from it: the text of the
// files inside. Node has no built-in ZIP reader, and this repo
// carries no dependencies, so this module reads the two entry
// shapes artefact uploads produce — stored (method 0) and
// deflated (method 8, via node:zlib). Anything else is refused
// in plain language rather than guessed at.
//
// This is a reader only: it never writes archives, and it treats
// every byte inside as untrusted data — names are returned as
// map keys, never used as filesystem paths here.
import { inflateRawSync } from "node:zlib";
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
function findEndOfCentralDirectory(buf) {
    // The end-of-central-directory record is 22 bytes plus an
    // optional comment of up to 64KiB; search backwards for it.
    const min = Math.max(0, buf.length - 22 - 0xffff);
    for (let at = buf.length - 22; at >= min; at -= 1) {
        if (buf.readUInt32LE(at) === EOCD_SIGNATURE)
            return at;
    }
    throw new Error("not a ZIP archive: no end-of-central-directory record");
}
// Read every entry in the archive as text.
// Returns a Map of entry name -> string contents.
export function unzipTextFiles(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const eocd = findEndOfCentralDirectory(buf);
    const count = buf.readUInt16LE(eocd + 10);
    let at = buf.readUInt32LE(eocd + 16);
    const files = new Map();
    for (let i = 0; i < count; i += 1) {
        if (buf.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
            throw new Error("not a ZIP archive: bad central directory entry");
        }
        const method = buf.readUInt16LE(at + 10);
        const compressedSize = buf.readUInt32LE(at + 20);
        const nameLength = buf.readUInt16LE(at + 28);
        const extraLength = buf.readUInt16LE(at + 30);
        const commentLength = buf.readUInt16LE(at + 32);
        const localOffset = buf.readUInt32LE(at + 42);
        const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
        if (buf.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
            throw new Error(`not a ZIP archive: bad local header for ${name}`);
        }
        const localNameLength = buf.readUInt16LE(localOffset + 26);
        const localExtraLength = buf.readUInt16LE(localOffset + 28);
        const dataAt = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = buf.subarray(dataAt, dataAt + compressedSize);
        let data;
        if (method === 0) {
            data = Buffer.from(compressed);
        }
        else if (method === 8) {
            data = inflateRawSync(compressed);
        }
        else {
            throw new Error(`unsupported ZIP compression method ${method} for ${name}`);
        }
        files.set(name, data.toString("utf8"));
        at += 46 + nameLength + extraLength + commentLength;
    }
    return files;
}
