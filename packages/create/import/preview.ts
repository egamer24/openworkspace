import type { ImportItem } from "./protocol.ts";

type PreviewItem =
  | Pick<ImportItem, "placement" | "folder" | "seen">
  | { skipped: string };

function addCount(map: Map<string, number>, key: string, count = 1) {
  map.set(key, (map.get(key) ?? 0) + count);
}

/** The dry-run report needs counts, even when the mailbox spans several files. */
export class ImportPreview {
  private readonly places = new Map<string, number>();
  private readonly folders = new Map<string, number>();
  private readonly skipped = new Map<string, number>();
  private unread = 0;
  private count = 0;

  add(item: PreviewItem) {
    this.count += 1;

    if ("skipped" in item) {
      addCount(this.skipped, item.skipped);

      return;
    }

    addCount(this.places, item.placement);
    this.addFolder(item.folder);

    if (!item.seen) this.unread += 1;
  }

  addFolder(folder: string | null | undefined, count = 1) {
    if (folder) addCount(this.folders, folder, count);
  }

  print(log: (message: string) => void, label: string) {
    const list = (map: Map<string, number>) =>
      [...map].map(([name, n]) => `${name} ${n}`).join(", ") || "none";

    log(`${label}: ${this.count} messages`);
    log(`  places: ${list(this.places)}`);
    log(`  folders: ${list(this.folders)}`);
    log(`  unread: ${this.unread}`);
    log(`  skipped: ${list(this.skipped)}`);
  }
}
