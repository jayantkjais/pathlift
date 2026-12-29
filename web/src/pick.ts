import type { Selection } from './protocol.ts';
import { by, button, bytes, count, icon, iconButton, ui } from './dom.ts';

type Kind = 'site' | 'html' | 'har';
type DropFile = FileSystemFileEntry;
type DropFolder = FileSystemDirectoryEntry;

async function dropped(transfer: DataTransfer, kind: Kind): Promise<Selection> {
  // Access transfer data synchronously while the drop event is trusted.
  const items = Array.from(transfer.items).filter((i) => i.kind === 'file');
  if (items.length !== 1) throw new Error('Drop one folder or one file here.');
  const entry = items[0].webkitGetAsEntry?.();
  if (entry?.isDirectory) {
    if (kind !== 'site') throw new Error('Drop a single ' + kind.toUpperCase() + ' file here.');
    const files: File[] = [],
      paths: string[] = [];
    let count = 0;
    async function collect(item: FileSystemEntry, depth: number) {
      if (depth > 64 || ++count > 18000 || files.length >= 15000)
        throw new Error('This folder is too large. Choose the built site, up to 15,000 files.');
      if (item.isFile) {
        const file = await new Promise<File>((ok, err) => (item as DropFile).file(ok, err));
        files.push(file);
        paths.push(item.fullPath.slice(1));
      } else {
        const reader = (item as DropFolder).createReader();
        for (;;) {
          const children = await new Promise<FileSystemEntry[]>((ok, err) =>
            reader.readEntries(ok, err)
          );
          if (!children.length) break;
          for (const child of children) await collect(child, depth + 1);
        }
      }
    }
    await collect(entry, 0);
    if (!files.length) throw new Error('Choose a folder with the built website inside.');
    return { kind: 'folder', files, paths };
  }
  const file = items[0].getAsFile();
  if (!file) throw new Error('Drop a ZIP, or use the folder picker.');
  return single(file, kind);
}
function single(file: File, kind: Kind): Selection {
  if (kind === 'site' && !/\.zip$/i.test(file.name))
    throw new Error('Choose a website ZIP, or use the folder button for a directory.');
  if (kind === 'har' && !/\.har$/i.test(file.name))
    throw new Error('Choose an exported network log ending in .har.');
  if (kind === 'html' && !/\.html?$/i.test(file.name))
    throw new Error('Choose an HTML-only copy of the homepage (.html or .htm).');
  return { kind: kind === 'site' ? 'zip' : 'html', files: [file] };
}
export function selectionName(input: Selection) {
  if (input.kind === 'folder')
    return (
      (input.paths?.[0] || input.files[0].webkitRelativePath).split('/')[0] || 'Website folder'
    );
  return input.files[0].name;
}

export function picker(id: string, kind: Kind, refresh: () => void, fail: (s: string) => void) {
  const area = by(id);
  const main = id === 'new-picker';
  let data: Selection | undefined;
  let revision = 0;
  const folder = ui('input');
  folder.type = 'file';
  folder.setAttribute('webkitdirectory', '');
  folder.multiple = true;
  folder.hidden = true;
  const singleFile = ui('input');
  singleFile.type = 'file';
  singleFile.hidden = true;
  const suffix = { site: 'ZIP', html: 'HTML', har: 'HAR' };
  function set(value?: Selection, shouldFocus = true) {
    revision++;
    data = value;
    area.removeAttribute('aria-busy');
    paint();
    refresh();
    if (shouldFocus) area.querySelector('button')?.focus({ preventScroll: true });
  }
  function paint() {
    area.replaceChildren();
    area.classList.toggle('chosen', !!data);
    area.classList.toggle('large', main);
    area.setAttribute(
      'aria-label',
      main ? 'New website build' : kind === 'har' ? 'Recorded visit' : 'Previous website build'
    );
    area.setAttribute('role', 'group');
    if (data) {
      const caption = ui('strong', 'path-name', selectionName(data));
      caption.title = caption.textContent ?? '';
      const size = data.files.reduce((total, f) => total + f.size, 0);
      const desc =
        data.kind === 'folder'
          ? count(data.files.length, 'file') + ' · ' + bytes(size)
          : bytes(size);
      const detail = ui('div', 'chosen-label', caption, ui('span', 'note', desc));
      area.append(
        icon(
          data.kind === 'folder'
            ? 'folder-check'
            : kind === 'site'
              ? 'file-archive'
              : 'file-check-2'
        ),
        detail,
        iconButton('Remove ' + selectionName(data), 'x', () => set())
      );
    } else {
      singleFile.accept =
        kind === 'site' ? '.zip,application/zip' : kind === 'html' ? '.htm,.html' : '.har';
      const controls = ui('div', 'choose');
      if (kind === 'site') {
        const dir = button('Choose folder', () => folder.click(), 'secondary', 'folder-open');
        dir.setAttribute(
          'aria-label',
          main ? 'Choose folder for new build' : 'Choose folder for previous release'
        );
        controls.append(dir);
      }
      const file = button(
        'Choose ' + suffix[kind],
        () => singleFile.click(),
        'secondary',
        kind === 'site' ? 'file-archive' : 'file'
      );
      file.setAttribute(
        'aria-label',
        kind === 'site'
          ? main
            ? 'Choose ZIP for new build'
            : 'Choose ZIP for previous release'
          : 'Choose ' + suffix[kind]
      );
      controls.prepend(file);
      if (main)
        area.append(
          ui(
            'p',
            'drop-title',
            icon('upload'),
            ui('span', 'for-drop', 'Drop your new build here'),
            ui('span', 'for-touch', 'Choose your new build')
          )
        );
      area.append(controls);
    }
    area.append(folder, singleFile);
  }
  function pick(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    if (files.length > 15000) {
      fail('Select a smaller build. Pathlift checks up to 15,000 files.');
      return;
    }
    try {
      set(
        input === folder
          ? { kind: 'folder', files, paths: files.map((f) => f.webkitRelativePath) }
          : single(files[0], kind)
      );
    } catch (err) {
      fail((err as Error).message);
    }
  }
  singleFile.onchange = () => pick(singleFile);
  folder.onchange = () => pick(folder);
  area.ondragover = (e) => {
    e.preventDefault();
    area.classList.add('over');
  };
  area.ondragleave = (e) => {
    if (!area.contains(e.relatedTarget as Node | null)) area.classList.remove('over');
  };
  area.ondrop = async (e) => {
    e.preventDefault();
    area.classList.remove('over');
    if (!e.dataTransfer) return;
    const start = ++revision;
    area.setAttribute('aria-busy', 'true');
    try {
      const value = await dropped(e.dataTransfer, kind);
      if (revision === start) set(value);
    } catch (err) {
      if (revision === start) fail('Could not read the drop. ' + (err as Error).message);
    } finally {
      if (revision === start) area.removeAttribute('aria-busy');
    }
  };
  paint();
  return {
    get: () => data,
    reset: () => set(undefined, false),
    select: (value: Kind) => {
      if (value !== kind) {
        kind = value;
        set(undefined, false);
      }
    },
  };
}
