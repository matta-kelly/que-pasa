/**
 * A backend: the place where a run's files are and its commands run, behind one interface. Two abilities, as in
 * LangChain Deep Agents' backend protocol: files (`FileBackend`), and commands on top of files (`SandboxBackend`).
 * Every path is the backend's own: relative to its root, or absolute under it. Every path a result gives is relative to
 * the root. A backend gives its errors back in the result, and throws only when it cannot run at all.
 */

/** Why an operation did nothing. Deep Agents' file errors, and the three of an edit. */
export type FileError =
  | "file_not_found"
  | "is_directory"
  | "invalid_path"
  | "permission_denied"
  | "string_not_found"
  | "string_not_unique"
  | "file_too_large";

/** What every result can say: that the operation did nothing, and why. `message` says more, for the model. */
export type Failed = { error?: FileError; message?: string };

export type FileInfo = { path: string; isDir: boolean };
export type LsResult = Failed & { files?: FileInfo[] };
export type ReadResult = Failed & {
  /** The lines asked for, each with its newline: whole, but for a first line too long to give, which is its start. */
  content?: string;
  /** It holds less than was asked for: the lines were too long to give in full. */
  truncated?: boolean;
  /** How many lines the file has. */
  totalLines?: number;
};
export type WriteResult = Failed & { path?: string };
export type EditResult = Failed & { path?: string; occurrences?: number };
export type GlobResult = Failed & {
  files?: string[];
  /** The search was cut: there can be more files than these. */
  truncated?: boolean;
};
export type GrepMatch = { path: string; line: number; text: string };
export type GrepResult = Failed & {
  matches?: GrepMatch[];
  /** The search was cut: there can be more matches than these. */
  truncated?: boolean;
};
/** One file of a download, as Deep Agents' `FileDownloadResponse`: its bytes, or why there are none. */
export type DownloadResult = Failed & { path: string; content?: Uint8Array };
export type ExecuteResult = {
  /** stdout and stderr, as they came. */
  output: string;
  /** null when the command was killed by a signal. */
  exitCode: number | null;
  /** The output kept only its tail. */
  truncated: boolean;
};

/** Files: read, write and search them. */
export interface FileBackend {
  /** The folder every path is under. */
  readonly root: string;
  /** What a folder holds, or the file itself. */
  ls(path: string): Promise<LsResult>;
  /** `limit` lines of a file, after the first `offset`. */
  read(path: string, offset: number, limit: number): Promise<ReadResult>;
  /** A file, whole, made with its folder if it has none. It replaces what was there. */
  write(path: string, content: string): Promise<WriteResult>;
  /** Replace `old` with `next` in a file: it must occur once, unless `all`. A file it cannot read whole is left as it is. */
  edit(
    path: string,
    old: string,
    next: string,
    all: boolean,
  ): Promise<EditResult>;
  /** The files under a folder whose path from that folder matches a glob. */
  glob(pattern: string, path: string): Promise<GlobResult>;
  /** The lines of the files under a path that hold a text, as is (not a pattern), in files matching `glob` if given: by path, then line. */
  grep(pattern: string, path: string, glob?: string): Promise<GrepResult>;
  /** Files, whole, as bytes: one result per path, in order, each with its own error. */
  download(paths: readonly string[]): Promise<DownloadResult[]>;
}

/** Files, and commands: a backend that can run a shell command. */
export interface SandboxBackend extends FileBackend {
  /** Names this sandbox, such as its container. */
  readonly id: string;
  /** Run a shell command in the root. The signal kills it, with every process it started, and the call rejects. */
  execute(
    command: string,
    options?: { signal?: AbortSignal },
  ): Promise<ExecuteResult>;
}

/** Whether a backend can run commands. */
export function canExecute(backend: FileBackend): backend is SandboxBackend {
  return typeof (backend as Partial<SandboxBackend>).execute === "function";
}
