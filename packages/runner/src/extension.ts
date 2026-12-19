// The PageWatt browser extension (apps/extension), when installed: one choice for every site and one shared copy of
// the model files. The runner embeds the extension's bridge page as a hidden frame. Without the extension the frame
// fails to load and nothing changes.

/** Ids of the extension: Edge Add-ons and the package on pagewatt.com share one. */
export const EXTENSION_IDS: string[] = ['haneomdpcjmeennofjdfndkllpnhncpf'];

export interface GlobalChoice { mode: 'ask' | 'all' | 'never'; scope: string[]; cap: number }

export class Extension {
  /** The choice was changed in the extension while this page is open. */
  onChange: () => void = () => {};
  constructor(public choice: GlobalChoice, private frame: HTMLIFrameElement, private origin: string) {}
  /** A line to the shared model files, for one sandbox worker. */
  files(): MessagePort {
    const c = new MessageChannel();
    this.frame.contentWindow?.postMessage('pagewatt:files', this.origin, [c.port2]);
    return c.port1;
  }
}

function connect(id: string): Promise<Extension | null> {
  return new Promise(resolve => {
    const origin = `chrome-extension://${id}`, frame = document.createElement('iframe');
    let ext: Extension | null = null;
    const none = () => { if (!ext) { removeEventListener('message', on); frame.remove(); resolve(null); } };
    const on = (e: MessageEvent) => {
      const c = e.data?.pagewatt as GlobalChoice | undefined;
      if (e.origin !== origin || e.source !== frame.contentWindow || !c) return;
      if (ext) { ext.choice = c; ext.onChange(); } else resolve(ext = new Extension(c, frame, origin));
    };
    addEventListener('message', on);
    frame.onload = () => setTimeout(none, 500); // also fires for the error page of a missing extension
    setTimeout(none, 3000);
    frame.style.display = 'none';
    frame.src = `${origin}/bridge.html`;
    document.documentElement.append(frame);
  });
}

export async function findExtension(ids: string[]): Promise<Extension | null> {
  if (!('chrome' in window)) return null; // Firefox and Safari can't have it
  return (await Promise.all(ids.filter(id => /^[a-p]{32}$/.test(id)).map(connect))).find(e => e) ?? null;
}
