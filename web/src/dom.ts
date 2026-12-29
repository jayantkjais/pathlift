export const by = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;
export function ui<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  klass = '',
  ...children: (string | Node)[]
) {
  const element = document.createElement(tag);
  if (klass) element.className = klass;
  element.append(...children);
  return element;
}
export function icon(id: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'),
    use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + id);
  svg.append(use);
  return svg;
}
export function button(text: string, fn: () => void, klass = 'secondary', symbol?: string) {
  const el = ui('button', klass);
  if (symbol) el.append(icon(symbol));
  el.append(text);
  el.type = 'button';
  el.onclick = fn;
  return el;
}
export function iconButton(name: string, symbol: string, fn: () => void) {
  const btn = button('', fn, 'iconbtn', symbol);
  btn.setAttribute('aria-label', name);
  btn.title = name;
  return btn;
}
export function field(label: string, control: HTMLElement) {
  return ui('label', 'field', label, control);
}
export function bytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
  return (n / 1048576).toFixed(1) + ' MiB';
}
export function count(n: number, noun: string, plural = noun + 's') {
  return n.toLocaleString('en-US') + ' ' + (n === 1 ? noun : plural);
}
export function download(data: Blob, name: string) {
  const url = URL.createObjectURL(data);
  const link = ui('a');
  link.download = name;
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export function focus(el: HTMLElement) {
  if (!el.matches('input,button,textarea,select,a,summary')) el.tabIndex = -1;
  el.focus({ preventScroll: true });
  const { top, bottom } = el.getBoundingClientRect();
  if (top < 0 || bottom > innerHeight) el.scrollIntoView({ block: 'nearest' });
}
export function openHelp(section: string) {
  const dialog = by<HTMLDialogElement>('guide');
  dialog
    .querySelectorAll('details')
    .forEach((item) => (item.open = item.id === 'guide-' + section));
  dialog.showModal();
  dialog.querySelector('.dialog-body')!.scrollTop = 0;
  if (section !== 'start') by('guide-' + section).scrollIntoView({ block: 'nearest' });
}
export function announce(text: string) {
  by('announce').textContent = text;
}
