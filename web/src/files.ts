import {
  BlobReader,
  BlobWriter,
  ERR_AMBIGUOUS_ARCHIVE,
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_INVALID_CRC32,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_OVERLAPPING_ENTRY,
  Uint8ArrayReader,
  WARNING_DUPLICATE_FILENAME,
  ZipReader,
  ZipWriter,
} from '@zip.js/zip.js/lib/zip-core-native.js';
import type { FileEntry } from '@zip.js/zip.js/lib/zip-core-native.js';
import type { Progress, Site, SiteFile } from './types.ts';

const MiB = 1024 * 1024;
const maxEntries = 15_000;
const maxZipBytes = 512 * MiB;
const maxDirectoryBytes = 12 * MiB;
const maxExpandedBytes = 1024 * MiB;
const maxTextFileBytes = 4 * MiB;
const maxTextBytes = 48 * MiB;
const maxDigestFileBytes = 32 * MiB;
const maxDigestBytes = 256 * MiB;
const maxSelectedFiles = 128;
const maxSelectedBytes = 48 * MiB;

const htmlPath = /\.html?$/i;
const javascriptPath = /\.m?js$/i;
const rootIndex = /^index\.html?$/i;
const nestedBuildIndex = /^(?:dist|build|out|\.output\/public)\/index\.html?$/i;
const hostFiles = new Set(['_redirects', '_headers', '_routes.json']);
const packagingNames = new Set([
  '__macosx',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.git',
  '.hg',
  '.svn',
  'node_modules',
]);
const privateNames = new Set([
  '.aws',
  '.docker',
  '.git-credentials',
  '.gnupg',
  '.htpasswd',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.ssh',
  '.envrc',
  'id_rsa',
  'id_dsa',
  'id_ed25519',
  'id_ecdsa',
]);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const zipLegacyName = new TextDecoder('windows-1252');

interface Input {
  path: string;
  size: number;
  read: () => Promise<ArrayBuffer>;
  readError?: string;
}

interface Selection {
  name: string;
  inputs: Map<string, Input>;
  notes: string[];
}

class IntakeError extends Error {}

class BoundedZipReader extends BlobReader {
  override async readUint8Array(offset: number, length: number) {
    // zip.js reads central-directory metadata in one buffer. Bound that allocation
    // before trusting any size from the archive.
    if (length > maxDirectoryBytes) {
      throw new IntakeError(
        'This ZIP has too much directory metadata. Select the built site folder or a smaller ZIP.'
      );
    }
    return super.readUint8Array(offset, length);
  }
}

function relativePath(name: string, directory = false, fromZip = false): string {
  const relative = fromZip && name.startsWith('./') ? name.slice(2) : name;
  const path = directory && relative.endsWith('/') ? relative.slice(0, -1) : relative;
  if (directory && fromZip && (name === '.' || name === './')) return '';
  const parts = path.split('/');
  if (
    path.length > 1024 ||
    parts.length > 64 ||
    /[\\\u0000-\u001f\u007f-\u009f\ud800-\udfff\p{Bidi_Control}]/u.test(path) ||
    parts.some((part) => /^[. ]*$/.test(part) || /^[a-z]:/i.test(part))
  ) {
    throw new IntakeError(
      'The selection contains an unsafe or unusually long filename. Choose a folder or ZIP with ordinary relative paths.'
    );
  }
  return path;
}

function isPackaging(path: string): boolean {
  return path
    .toLowerCase()
    .split('/')
    .some((part) => packagingNames.has(part) || part.startsWith('._'));
}

function isPrivate(path: string): boolean {
  return path
    .toLowerCase()
    .split('/')
    .some(
      (part) =>
        privateNames.has(part) ||
        /^\.env(?:$|[.\-_])/.test(part) ||
        /^(?:[._]?secrets?|[._]?credentials?)(?:$|[.\-_])/.test(part) ||
        /\.(?:key|pem|ppk|p12|pfx|jks|keystore)$/.test(part)
    );
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function commonFolder(paths: Iterable<string>): string | undefined {
  let prefix: string | undefined;
  for (const path of paths) {
    const slash = path.indexOf('/');
    if (slash < 0) return undefined;
    const folder = path.slice(0, slash);
    if (prefix !== undefined && folder !== prefix) return undefined;
    prefix = folder;
  }
  return prefix;
}

function addInput(inputs: Map<string, Input>, input: Input): void {
  if (inputs.has(input.path)) {
    throw new IntakeError(
      'The selection contains duplicate file paths. Choose a folder or ZIP with one copy of each file.'
    );
  }
  inputs.set(input.path, input);
}

function validateTree(inputs: ReadonlyMap<string, unknown>, directories: Set<string>): void {
  for (const path of [...directories, ...inputs.keys()]) {
    if (directories.has(path) && inputs.has(path)) {
      throw new IntakeError('The selection uses the same path for a file and a folder.');
    }
    let slash = path.indexOf('/');
    while (slash >= 0) {
      if (inputs.has(path.slice(0, slash))) {
        throw new IntakeError('The selection uses the same path for a file and a folder.');
      }
      slash = path.indexOf('/', slash + 1);
    }
  }
}

function textKind(path: string): boolean {
  return htmlPath.test(path) || /\.css$/i.test(path) || hostFiles.has(path);
}

function selection(
  name: string,
  inputs: Map<string, Input>,
  root: string | undefined,
  notes: string[]
): Selection {
  if (root === undefined) return { name, inputs, notes };

  const relative = new Map<string, Input>();
  for (const input of inputs.values()) {
    const path = input.path.slice(root.length + 1);
    relative.set(path, { ...input, path });
  }
  return { name, inputs: relative, notes };
}

async function readInput(input: Input): Promise<ArrayBuffer> {
  if (input.readError) throw new IntakeError(input.readError);
  let bytes: ArrayBuffer;
  try {
    bytes = await input.read();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === ERR_INVALID_CRC32) {
      throw new IntakeError('The ZIP checksum failed. Create a new ZIP from your built site.');
    }
    if (
      message === ERR_INVALID_UNCOMPRESSED_SIZE ||
      message === ERR_OVERLAPPING_ENTRY ||
      message === ERR_AMBIGUOUS_ARCHIVE
    ) {
      throw new IntakeError(
        'The file has inconsistent ZIP metadata. Create a new ZIP from your built site.'
      );
    }
    throw new IntakeError('The file could not be read.');
  }
  if (bytes.byteLength !== input.size) {
    throw new IntakeError('The file size changed or did not match the selection.');
  }
  return bytes;
}

async function readSite({ name, inputs, notes }: Selection, onProgress?: Progress): Promise<Site> {
  const paths = [...inputs.keys()];
  if (!paths.some((path) => htmlPath.test(path))) {
    throw new IntakeError(
      'No HTML files were found. Build your site, then select the output folder or a ZIP of that folder.'
    );
  }
  const enclosingFolder = commonFolder(paths);
  const nestedIndex =
    paths.find((path) => nestedBuildIndex.test(path)) ??
    (enclosingFolder === undefined
      ? undefined
      : paths.find((path) => nestedBuildIndex.test(path.slice(enclosingFolder.length + 1))));
  if (nestedIndex !== undefined) {
    const nestedFolder = nestedIndex.slice(0, nestedIndex.lastIndexOf('/'));
    notes.push(
      `Found ${nestedIndex}. If ${nestedFolder} is your deployment folder, select it directly to check URLs from the correct root.`
    );
  }

  const files = new Map<string, SiteFile>();
  const subtle = globalThis.crypto?.subtle;
  let textBytes = 0;
  let digestBytes = 0;
  let missingDigests = 0;
  let unparsedJavaScript = 0;
  onProgress?.(0, inputs.size);

  // Reserve space for the documents that establish routes before optional
  // module discovery. Keep the original entry order in the returned Map.
  let reserved = 0;
  for (const input of inputs.values()) {
    if (
      textKind(input.path) &&
      !input.readError &&
      input.size <= maxTextFileBytes &&
      reserved + input.size <= maxTextBytes
    )
      reserved += input.size;
  }

  // Analyze the text budget and the fingerprint budget independently. Read one
  // file at a time and retain only its text and digest, never its byte buffer.
  for (const input of inputs.values()) {
    const { path } = input;
    const file: SiteFile = { path, size: input.size };
    const isJavaScript = javascriptPath.test(path);
    const isText = isJavaScript || textKind(path);
    if (
      !isJavaScript &&
      isText &&
      !input.readError &&
      input.size <= maxTextFileBytes &&
      input.size <= reserved
    )
      reserved -= input.size;
    const readText =
      isText &&
      input.size <= maxTextFileBytes &&
      textBytes + input.size + (isJavaScript ? reserved : 0) <= maxTextBytes;
    const hashBytes =
      subtle !== undefined &&
      input.size <= maxDigestFileBytes &&
      digestBytes + input.size <= maxDigestBytes;
    if (input.readError) {
      file.readError = input.readError;
    } else if (readText || hashBytes) {
      textBytes += readText ? input.size : 0;
      digestBytes += hashBytes ? input.size : 0;
      let bytes: ArrayBuffer | undefined;
      try {
        bytes = await readInput(input);
      } catch (error) {
        file.readError =
          error instanceof IntakeError ? error.message : 'The file could not be read.';
      }
      if (bytes !== undefined && readText) {
        try {
          file.text = utf8.decode(bytes);
        } catch {
          if (!isJavaScript) file.readError = 'The file is not valid UTF-8.';
        }
      }
      if (bytes !== undefined && subtle && hashBytes) {
        try {
          const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
          file.digest = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
        } catch {
          // The text is still available when the browser cannot fingerprint a file.
        }
      }
    }
    if (isJavaScript && file.text === undefined && !file.readError) unparsedJavaScript++;
    if (isText && !isJavaScript && !readText && !file.readError) {
      file.readError =
        input.size > maxTextFileBytes
          ? 'This file exceeds the 4 MiB text inspection limit.'
          : 'The selection reached the 48 MiB text inspection limit.';
    }
    if (file.digest === undefined) missingDigests++;
    files.set(path, file);
    onProgress?.(files.size, inputs.size);
  }
  if (missingDigests) {
    const count = countLabel(missingDigests, 'file', 'files');
    notes.push(
      `Content fingerprints are unavailable for ${count}. Comparison can use their paths and sizes.`
    );
  }
  if (unparsedJavaScript) {
    const count = countLabel(unparsedJavaScript, 'file', 'files');
    notes.push(
      `JavaScript imports were not checked in ${count} because of text limits or invalid UTF-8.`
    );
  }
  return { name, files, notes };
}

function folderSelection(files: File[]): Selection {
  if (files.length > maxEntries) {
    throw new IntakeError(
      'This folder contains more than 15,000 files. Select a smaller built site folder.'
    );
  }
  const inputs = new Map<string, Input>();
  let allFromDirectoryPicker = true;
  let packagingCount = 0;
  let privateCount = 0;
  for (const file of files) {
    const path = relativePath(file.webkitRelativePath || file.name);
    if (isPrivate(path)) {
      privateCount++;
      continue;
    }
    if (isPackaging(path)) {
      packagingCount++;
      continue;
    }
    allFromDirectoryPicker &&= Boolean(file.webkitRelativePath);
    addInput(inputs, { path, size: file.size, read: () => file.arrayBuffer() });
  }
  validateTree(inputs, new Set());
  const root = allFromDirectoryPicker ? commonFolder(inputs.keys()) : undefined;
  const notes = exclusionNotes(packagingCount, privateCount, 0);
  return selection(root ?? 'Selected files', inputs, root, notes);
}

export async function readFolder(files: File[], onProgress?: Progress): Promise<Site> {
  return readSite(folderSelection(files), onProgress);
}

function exclusionNotes(
  packagingCount: number,
  privateCount: number,
  linkedCount: number
): string[] {
  const notes: string[] = [];
  if (packagingCount) {
    notes.push(
      `Skipped ${countLabel(packagingCount, 'packaging or development entry', 'packaging or development entries')}.`
    );
  }
  if (privateCount) {
    notes.push(
      `Skipped ${countLabel(privateCount, 'private configuration or key entry', 'private configuration or key entries')}.`
    );
  }
  if (linkedCount) {
    notes.push(
      `Skipped ${countLabel(linkedCount, 'link or special filesystem entry', 'links or special filesystem entries')}.`
    );
  }
  return notes;
}

async function unzipFile(entry: FileEntry): Promise<ArrayBuffer> {
  // A fixed destination and a size check on every chunk also bound archives
  // whose local or central headers understate the decompressed size.
  const buffer = new ArrayBuffer(entry.uncompressedSize);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      if (offset + chunk.byteLength > bytes.byteLength) {
        throw new Error(ERR_INVALID_UNCOMPRESSED_SIZE);
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    },
  });
  await entry.getData(sink, { checkCrc32: true, checkOverlappingEntry: true });
  if (offset !== bytes.byteLength) throw new Error(ERR_INVALID_UNCOMPRESSED_SIZE);
  return buffer;
}

async function zipSelection(file: File): Promise<Selection> {
  if (file.size > maxZipBytes) {
    throw new IntakeError(
      'This ZIP exceeds 512 MiB. Select the built site folder or a smaller ZIP.'
    );
  }
  // The native zip.js entry point uses Compression Streams or its bundled JS
  // codec. It loads no WASM and we disable further workers.
  const zip = new ZipReader(new BoundedZipReader(file), {
    useWebWorkers: false,
    useCompressionStream: true,
    strictness: 'strict',
    filenameValidation: 'tolerant',
  });
  const inputs = new Map<string, Input>();
  const directories = new Set<string>();
  let entries = 0;
  let declaredBytes = 0;
  let declaredCompressedBytes = 0;
  let packagingCount = 0;
  let privateCount = 0;
  let linkedCount = 0;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      if (++entries > maxEntries) {
        throw new IntakeError(
          'This ZIP contains more than 15,000 entries. Select a smaller built site folder or ZIP.'
        );
      }
      if (
        !Number.isSafeInteger(entry.uncompressedSize) ||
        entry.uncompressedSize < 0 ||
        !Number.isSafeInteger(entry.compressedSize) ||
        entry.compressedSize < 0
      ) {
        throw new IntakeError(
          'The ZIP has invalid file sizes. Create a new ZIP from your built site.'
        );
      }
      declaredBytes += entry.uncompressedSize;
      declaredCompressedBytes += entry.compressedSize;
      if (declaredBytes > maxExpandedBytes) {
        throw new IntakeError(
          'This ZIP would expand beyond 1 GiB. Select the built site folder or a smaller ZIP.'
        );
      }
      if (declaredCompressedBytes > file.size) {
        throw new IntakeError(
          'The ZIP has inconsistent file sizes. Create a new ZIP from your built site.'
        );
      }
      const path = relativePath(entry.filename, entry.directory, true);
      if (!path) continue;
      // A Unicode filename extra field may replace the raw ZIP name. Check both.
      const rawPath = entry.extraFieldUnicodePath?.valid
        ? relativePath(zipLegacyName.decode(entry.rawFilename), entry.directory, true)
        : path;
      if (isPrivate(path) || isPrivate(rawPath)) {
        privateCount++;
        continue;
      }
      if (isPackaging(path) || isPackaging(rawPath)) {
        packagingCount++;
        continue;
      }
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (
        entry.symlink ||
        (type && type !== 0o100000 && type !== 0o040000) ||
        entry.externalFileAttributes & 0x400
      ) {
        linkedCount++;
        continue;
      }
      if (entry.directory) {
        directories.add(path);
        continue;
      }
      const input: Input = { path, size: entry.uncompressedSize, read: () => unzipFile(entry) };
      if (entry.encrypted) {
        input.readError = 'The file is encrypted. Use a ZIP without a password.';
      } else if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        input.readError =
          'The ZIP uses an unsupported compression method. Create a ZIP with standard Deflate or Store compression.';
      } else if (input.size > maxTextFileBytes && input.size > entry.compressedSize * 1000) {
        input.readError = 'The file expands too much to inspect safely.';
      }
      addInput(inputs, input);
    }
    validateTree(inputs, directories);
    const root = commonFolder(inputs.keys());
    const wrapper =
      root !== undefined &&
      [...inputs.keys()].some((path) => rootIndex.test(path.slice(root.length + 1)))
        ? root
        : undefined;
    const notes = exclusionNotes(packagingCount, privateCount, linkedCount);
    if (wrapper !== undefined) {
      notes.push(
        `Using ${wrapper} as the site root because it contains the ZIP's files and an index page.`
      );
    }
    return selection(file.name, inputs, wrapper, notes);
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    if (
      error instanceof Error &&
      error.message === ERR_AMBIGUOUS_ARCHIVE &&
      'reason' in error &&
      error.reason === WARNING_DUPLICATE_FILENAME
    ) {
      throw new IntakeError(
        'The ZIP contains duplicate file paths. Create a new ZIP with one copy of each file.'
      );
    }
    if (error instanceof Error && error.message === ERR_ENCRYPTED_CENTRAL_DIRECTORY) {
      throw new IntakeError('The ZIP is encrypted. Use a ZIP without a password.');
    }
    throw new IntakeError(
      'The ZIP could not be opened. Create a new ZIP from your built site and try again.'
    );
  } finally {
    await zip.close();
  }
}

export async function readZip(file: File, onProgress?: Progress): Promise<Site> {
  return readSite(await zipSelection(file), onProgress);
}

export async function readSelected(
  files: File[],
  paths: Set<string>
): Promise<Map<string, Uint8Array>> {
  if (paths.size > maxSelectedFiles) {
    throw new IntakeError('Select up to 128 files to restore at a time.');
  }
  if (paths.size === 0) return new Map();

  const first = files[0];
  const source =
    first && files.length === 1 && !first.webkitRelativePath && /\.zip$/i.test(first.name)
      ? await zipSelection(first)
      : folderSelection(files);
  const selected: Input[] = [];
  let size = 0;
  for (const path of paths) {
    relativePath(path);
    const input = source.inputs.get(path);
    if (!input) {
      throw new IntakeError(
        'A file selected for restoration is missing. Choose the same previous build you compared.'
      );
    }
    if (input.readError) throw new IntakeError(input.readError);
    size += input.size;
    if (input.size > maxDigestFileBytes || size > maxSelectedBytes) {
      throw new IntakeError('Restore up to 48 MiB total, with a 32 MiB limit per file.');
    }
    selected.push(input);
  }

  const result = new Map<string, Uint8Array>();
  for (const input of selected) {
    result.set(input.path, new Uint8Array(await readInput(input)));
  }
  return result;
}

export async function zipFiles(files: Map<string, Uint8Array>): Promise<Uint8Array> {
  let assets = 0;
  let assetBytes = 0;
  for (const [path, bytes] of files) {
    relativePath(path);
    if (isPrivate(path) || isPackaging(path) || path.includes(':')) {
      throw new IntakeError('The ZIP can only contain public files with safe relative paths.');
    }
    const size = bytes.byteLength;
    if (path === '_redirects') {
      if (size > maxTextFileBytes) throw new IntakeError('The _redirects file exceeds 4 MiB.');
    } else {
      assets++;
      assetBytes += size;
      if (assets > maxSelectedFiles || size > maxDigestFileBytes || assetBytes > maxSelectedBytes) {
        throw new IntakeError(
          'Restore up to 128 files and 48 MiB total, with a 32 MiB limit per file.'
        );
      }
    }
  }
  validateTree(files, new Set());

  // Keep stored entries bounded and avoid recompressing already-compressed assets.
  const writer = new ZipWriter(new BlobWriter(), {
    useWebWorkers: false,
    level: 0,
    dataDescriptor: false,
  });
  for (const [path, bytes] of files) {
    await writer.add(path, new Uint8ArrayReader(bytes));
  }
  return new Uint8Array(await (await writer.close()).arrayBuffer());
}
