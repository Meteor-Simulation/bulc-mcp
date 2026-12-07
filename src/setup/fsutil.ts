// File helpers for editing client configuration: read with BOM / line-ending detection, one backup per run, atomic write.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BACKUP_SUFFIX = ".bulc-mcp-backup";

export interface TextFile {
  path: string;
  exists: boolean;
  /** Content without the BOM. */
  text: string;
  bom: boolean;
  eol: "\n" | "\r\n";
}

export class FileError extends Error {
  constructor(
    message: string,
    readonly file: string,
  ) {
    super(message);
  }
}

export function readText(file: string): TextFile {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { path: file, exists: false, text: "", bom: false, eol: "\n" };
    throw new FileError(
      `파일을 읽을 수 없습니다 / cannot read ${file}: ${(err as Error).message}. ` +
        "권한을 확인하고 다시 실행하세요. / Check the file's permissions and run again.",
      file,
    );
  }
  let text = buf.toString("utf8");
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return { path: file, exists: true, text, bom, eol: crlf > lf ? "\r\n" : "\n" };
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** rename with a few retries — on Windows another program (an editor, an antivirus scan) may hold the file for a moment. */
function renameRetry(from: string, to: string): void {
  let last: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      last = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
      sleep(80 * (i + 1));
    }
  }
  throw last;
}

/** Write via a temp file in the same folder, then rename over the target. Creates missing parent folders. */
export function writeAtomic(file: string, content: string, bom = false): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, (bom ? "\uFEFF" : "") + content, { encoding: "utf8", flag: "wx" });
    try {
      const st = fs.statSync(file);
      if (process.platform !== "win32") fs.chmodSync(tmp, st.mode & 0o7777);
    } catch {
      /* new file */
    }
    renameRetry(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    const code = (err as NodeJS.ErrnoException).code;
    const busy = code === "EPERM" || code === "EBUSY" || code === "EACCES";
    throw new FileError(
      `파일을 쓸 수 없습니다 / cannot write ${file}: ${(err as Error).message}. ` +
        (busy
          ? "다른 프로그램이 파일을 쓰고 있거나 권한이 없습니다. 그 앱을 닫고 다시 실행하세요. / Another program holds the file or access is denied — close that app and run again."
          : "디스크 공간과 권한을 확인하고 다시 실행하세요. / Check disk space and permissions, then run again."),
      file,
    );
  }
}

/** Files already backed up in this run (one backup per file per run). */
export type BackupLog = Map<string, string>;

/**
 * Back the file up to <file>.bulc-mcp-backup before the first change of this run. An existing backup with identical
 * content is kept as it is. Returns the backup path, or null when the file does not exist yet.
 */
export function backupOnce(file: string, log: BackupLog): string | null {
  const done = log.get(file);
  if (done) return done;
  let original: Buffer;
  try {
    original = fs.readFileSync(file);
  } catch {
    return null;
  }
  const backup = file + BACKUP_SUFFIX;
  let same = false;
  try {
    same = fs.readFileSync(backup).equals(original);
  } catch {
    same = false;
  }
  if (!same) {
    const tmp = `${backup}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, original);
      renameRetry(tmp, backup);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw new FileError(
        `백업을 만들 수 없어 파일을 바꾸지 않았습니다 / could not back up ${file} (${(err as Error).message}), so it was not changed. ` +
          "폴더의 쓰기 권한을 확인하세요. / Check write permission on the folder.",
        file,
      );
    }
  }
  log.set(file, backup);
  return backup;
}

/** Ensure text ends with exactly the given line ending when it is not empty. */
export function withFinalEol(text: string, eol: string): string {
  if (!text) return text;
  return /\r?\n$/.test(text) ? text : text + eol;
}
