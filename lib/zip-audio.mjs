import yauzl from "yauzl";
import { InputError } from "./cdr.mjs";
import { callForFile, inPeriod } from "./audio-source.mjs";

const maxArchiveEntries = 5_000;
const maxAudioFiles = 60;
const maxEntryBytes = 32 * 1024 * 1024;
const maxExpandedBytes = 256 * 1024 * 1024;

function openArchive(bytes) {
  return yauzl.fromBufferPromise(bytes, { validateEntrySizes: true, strictFileNames: true });
}

async function readEntry(zipfile, entry, remainingBytes) {
  const stream = await zipfile.openReadStreamPromise(entry);
  const parts = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxEntryBytes || size > remainingBytes) {
      stream.destroy();
      throw new InputError("Rozbalená data překračují limit ZIP importu.");
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

export async function importAudioZip(bytes, { from, to }, store) {
  let zipfile;
  try {
    const parsedFrom = new Date(`${from}T00:00:00Z`);
    const parsedTo = new Date(`${to}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
        !Number.isFinite(+parsedFrom) || parsedFrom.toISOString().slice(0, 10) !== from ||
        !Number.isFinite(+parsedTo) || parsedTo.toISOString().slice(0, 10) !== to || from > to) {
      throw new InputError("Zvolte platné období importu.");
    }
    zipfile = await openArchive(bytes);
    const source = { name: "ZIP" };
    const calls = [];
    const audio = new Map();
    const issues = [];
    let entryCount = 0;
    let expandedBytes = 0;
    for await (const entry of zipfile.eachEntry()) {
      entryCount += 1;
      if (entryCount > maxArchiveEntries) throw new InputError(`ZIP obsahuje více než ${maxArchiveEntries} položek.`);
      if (entry.fileName.endsWith("/")) continue;
      if (entry.fileName.startsWith("/") || entry.fileName.split(/[\\/]/).includes("..") || entry.fileName.includes("\0")) {
        issues.push({ file: entry.fileName.slice(0, 200), message: "Nebezpečná cesta v ZIPu byla přeskočena." });
        continue;
      }
      if (!/\.(wav|mp3)$/i.test(entry.fileName)) continue;
      if (calls.length >= maxAudioFiles) throw new InputError(`ZIP může obsahovat nejvýše ${maxAudioFiles} nahrávek.`);
      if (entry.uncompressedSize > maxEntryBytes || expandedBytes + entry.uncompressedSize > maxExpandedBytes) {
        issues.push({ file: entry.fileName, message: "Soubor nebo rozbalený objem překračuje limit." });
        continue;
      }
      const modifiedAt = entry.getLastModDate();
      if (!(modifiedAt instanceof Date) || !Number.isFinite(+modifiedAt)) {
        issues.push({ file: entry.fileName, message: "Soubor nemá platné datum změny." });
        continue;
      }
      if (!inPeriod(modifiedAt, from, to)) continue;
      try {
        const file = {
          name: entry.fileName.split(/[\\/]/).at(-1), relativePath: entry.fileName,
          modifiedAt, size: entry.uncompressedSize,
        };
        const call = callForFile(source, file, calls.length);
        if (audio.has(call.audioName) || calls.some((item) => item.key === call.key)) {
          issues.push({ file: entry.fileName, message: "Stejné ID hovoru se v ZIPu opakuje." });
          continue;
        }
        const contents = await readEntry(zipfile, entry, maxExpandedBytes - expandedBytes);
        expandedBytes += contents.length;
        calls.push(call);
        audio.set(call.audioName, { bytes: contents, format: call.audioName.endsWith(".mp3") ? "mp3" : "wav" });
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        issues.push({ file: entry.fileName, message: error.message });
      }
    }
    if (!calls.length) throw new InputError("V ZIPu nejsou platné WAV/MP3 nahrávky v zadaném období.");
    return store.importBatch(calls, audio, issues);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("ZIP se nepodařilo otevřít nebo obsahuje poškozenou nahrávku.");
  } finally {
    zipfile?.close();
  }
}
