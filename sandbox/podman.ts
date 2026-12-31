import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { SandboxBackend } from "./backend.ts";
import { run, type Ran } from "./process.ts";
import { shellBackend } from "./shell.ts";

/**
 * What a container sees at `target`: a folder of the host (`source`), or a folder of a podman named volume (`volume`,
 * at `subpath` in it, or all of it). A volume's subpath must be there before the container is made.
 */
export type Mount =
  | { source: string; volume?: undefined; target: string; readOnly?: boolean }
  | {
      volume: string;
      source?: undefined;
      subpath?: string;
      target: string;
      readOnly?: boolean;
    };

/** A mount as podman's `run` takes it. */
function mountArgs(m: Mount): string[] {
  if (m.volume === undefined)
    return ["--volume", `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`];
  const fields = [
    "type=volume",
    `source=${m.volume}`,
    `target=${m.target}`,
    ...(m.subpath ? [`subpath=${m.subpath}`] : []),
    ...(m.readOnly ? ["ro"] : []),
  ];
  return ["--mount", fields.join(",")];
}

/** One container, as the host sets it: what it runs, what it sees, and what bounds it. */
export type PodmanOptions = {
  /** The container's name: one per sandbox, so a process that starts again finds it. */
  name: string;
  image: string;
  /** The folders it sees, of the host or of a volume. Nothing else of the host is in it. */
  mounts: readonly Mount[];
  /** Its root: every path is under it. */
  workdir?: string;
  /** "none" by default: no network. */
  network?: string;
  /** The user commands run as, such as "1000:1000". */
  user?: string;
  /** Such as "4g". */
  memory?: string;
  /** Such as 3. */
  cpus?: number;
  /** Any other `podman run` options, such as `--userns=keep-id`. */
  runArgs?: readonly string[];
};

/** The label that holds a hash of the options a container was made with. */
const label = "que-pasa.sandbox";

/** podman's exit code for a container that is not there. */
const noContainer = 125;

/** The variable that marks every process of one call which can be stopped. */
const callMark = "QUE_PASA_CALL";

/**
 * Kills each process whose environment holds the mark `$1`: a command's own, and any it started, also in the background.
 * It looks again while it finds one, since a process can start another meanwhile.
 */
const killMarked = `for pass in 1 2 3 4 5; do
  found=
  for p in /proc/[0-9]*; do
    grep -qsF -e "$1" "$p/environ" && kill -9 "\${p#/proc/}" 2>/dev/null && found=1
  done
  [ "$found" ] || break
done`;

/** How often a stop looks for a command that has not ended yet, before it gives up on the container. */
const stopTries = 50;

/** A Podman container that outlives the process, as a backend. */
export type Podman = SandboxBackend & {
  /** Remove the container. The next call makes it again. */
  close(): Promise<void>;
};

/**
 * A Podman container as a backend: every operation execs into it, so its mounts, its network and its limits are the
 * wall. It is made on its first call and kept: started again if it stopped, made again if it is gone, so a run that
 * resumes after a restart works with no host step. One made with other options is refused, never used.
 */
export function podman(options: PodmanOptions): Podman {
  const { name, image, mounts, workdir = "/work" } = options;
  if (!posix.isAbsolute(workdir))
    throw new Error(`podman: the workdir must be absolute, not "${workdir}"`);
  const config = createHash("sha256")
    .update(
      JSON.stringify([
        image,
        mounts,
        workdir,
        options.network ?? "none",
        options.user ?? null,
        options.memory ?? null,
        options.cpus ?? null,
        options.runArgs ?? [],
      ]),
    )
    .digest("hex")
    .slice(0, 16);

  const podmanOf = async (
    args: string[],
    stdin?: string,
    signal?: AbortSignal,
  ) =>
    run("podman", args, {
      ...(stdin === undefined ? {} : { stdin }),
      ...(signal === undefined ? {} : { signal }),
    });
  const must = (what: string, ran: Ran) => {
    if (ran.code !== 0)
      throw new Error(
        `podman ${what} ${name}: exit ${ran.code}: ${(ran.stderr || ran.stdout).trim().slice(-400)}`,
      );
    return ran.stdout.trim();
  };

  /** The container's label and whether it runs, or undefined when there is none. */
  async function inspect() {
    const ran = await podmanOf([
      "container",
      "inspect",
      "--format",
      `{{index .Config.Labels "${label}"}} {{.State.Running}}`,
      name,
    ]);
    if (ran.code !== 0) return undefined;
    const [made, running] = ran.stdout.trim().split(" ");
    return { made, running: running === "true" };
  }

  /** Keep it, start it, or make it: and refuse one made with other options. */
  async function ensure() {
    let found = await inspect();
    if (!found) {
      const made = await podmanOf([
        "run",
        "--detach",
        "--name",
        name,
        "--label",
        `${label}=${config}`,
        "--network",
        options.network ?? "none",
        ...(options.user ? ["--user", options.user] : []),
        ...(options.memory ? ["--memory", options.memory] : []),
        ...(options.cpus ? ["--cpus", String(options.cpus)] : []),
        ...(options.runArgs ?? []),
        ...mounts.flatMap(mountArgs),
        "--workdir",
        workdir,
        image,
        "sleep",
        "infinity",
      ]);
      if (made.code === 0) return;
      // Another process made it first: it is checked as any found one.
      found = await inspect();
      if (!found) must("run", made);
    }
    if (found!.made !== config) {
      throw new Error(
        `podman: the container "${name}" was made with other options: remove it, or give this sandbox another name`,
      );
    }
    if (!found!.running) must("start", await podmanOf(["start", name]));
  }

  let ready: Promise<void> | undefined;
  const ensured = () => {
    ready ??= ensure().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    return ready;
  };

  const backend = shellBackend({
    id: name,
    root: workdir,
    async exec({ script, args = [], stdin, signal }) {
      signal?.throwIfAborted();
      const mark = `${callMark}=${randomUUID()}`;
      const client = new AbortController();
      const call = async () => {
        await ensured();
        signal?.throwIfAborted();
        return podmanOf(
          [
            "exec",
            ...(signal === undefined ? [] : ["--env", mark]),
            ...(stdin === undefined ? [] : ["--interactive"]),
            "--workdir",
            workdir,
            name,
            "sh",
            "-c",
            script,
            "sh",
            ...args,
          ],
          stdin,
          client.signal,
        );
      };
      let ended = false;
      // Killing podman's own process leaves the command running in the container, so a stop kills it there: then podman
      // ends too. Again until it has, since the command may not have started yet when the stop comes.
      const stop = async () => {
        for (let i = 0; i < stopTries && !ended; i += 1) {
          await podmanOf(["exec", name, "sh", "-c", killMarked, "sh", mark]);
          await setTimeout(100);
        }
      };
      const onAbort = () =>
        void stop()
          .catch(() => {})
          .finally(() => client.abort(signal!.reason));
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        let ran = await call();
        signal?.throwIfAborted();
        // Gone since it was made, such as by a host restart: made again, once.
        if (ran.code === noContainer && !(await inspect())) {
          ready = undefined;
          ran = await call();
          signal?.throwIfAborted();
        }
        return ran;
      } finally {
        ended = true;
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });

  return {
    ...backend,
    async close() {
      ready = undefined;
      must(
        "rm",
        await podmanOf(["rm", "--force", "--ignore", "--time", "0", name]),
      );
    },
  };
}
