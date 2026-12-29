import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { StartupError } from "../config/config.js";

const exec = promisify(execFile);

const NETWORK = "bellhop-jobs";
const BRIDGE = "bellhop0"; // deploy/firewall.sh knows it by this name
const FIREWALL_STAMP = "/run/bellhop-firewall";
const OWNER_LABEL = "bellhop.data";
const STDERR_KEPT = 4000;

export interface ContainerRun {
  name: string;
  image: string;
  command: string[];
  /** Mounted at /work, the folder the command starts in. */
  workDir: string;
  /** Passed by name only, so values never show in the process list. */
  env: Record<string, string>;
  stdin: string;
  signal: AbortSignal;
  onLine: (line: string) => void;
}

export interface Containers {
  /** Runs to the end. If the signal fires, kills the container and then rejects. */
  run(options: ContainerRun): Promise<{ exitCode: number; stderr: string }>;
}

/** Runs containers with the docker command. */
export class DockerContainers implements Containers {
  readonly #owner: string;

  /** Containers are labelled with the data folder, so one Bellhop never removes another's. */
  constructor(dataDir: string) {
    this.#owner = `${OWNER_LABEL}=${dataDir}`;
  }

  /** Checks at startup that jobs will be able to run, and run safely. */
  async prepare(images: string[]): Promise<void> {
    await docker("version", "--format", "{{.Server.Version}}").catch((error) => {
      throw new StartupError(`cannot reach Docker: ${error.message}`);
    });
    for (const image of new Set(images)) {
      await docker("image", "inspect", image).catch(() => {
        throw new StartupError(`Docker image ${image} is missing. The default one is built with "pnpm build-image".`);
      });
    }

    const format = `{{.EnableIPv6}} {{index .Options "com.docker.network.bridge.name"}}`;
    const network = () => docker("network", "inspect", NETWORK, "--format", format);
    const found = await network().catch(async () => {
      await docker("network", "create", "-o", `com.docker.network.bridge.name=${BRIDGE}`, NETWORK);
      return network();
    });
    if (found !== `false ${BRIDGE}`) {
      throw new StartupError(
        `the Docker network ${NETWORK} must have IPv6 off and its bridge named ${BRIDGE}. Remove it, and Bellhop will make it again.`,
      );
    }
    // Only a Linux server has these rules. Docker on a Mac runs in its own virtual machine.
    if (process.platform === "linux" && !existsSync(FIREWALL_STAMP)) {
      throw new StartupError("the firewall rules are not in place: run deploy/firewall.sh as root");
    }
  }

  /** Kills containers left by a Bellhop that went down. */
  async removeLeftovers(): Promise<void> {
    const ids = await docker("ps", "-aq", "--filter", `label=${this.#owner}`);
    if (ids) await docker("rm", "-f", ...ids.split("\n"));
  }

  /** Removes old builds of the job image that nothing uses. */
  async pruneImages(): Promise<void> {
    await docker("image", "prune", "-f", "--filter", "label=bellhop.image");
  }

  async run(o: ContainerRun): Promise<{ exitCode: number; stderr: string }> {
    o.signal.throwIfAborted();
    // Creating and starting are separate steps, and creating is never cut short. So whenever the
    // signal fires, either there is no container or it is known by name and can be removed.
    await this.#create(o);
    const remove = () => docker("rm", "-f", o.name);
    let removing: Promise<unknown> | undefined;
    const onAbort = () => (removing = remove());
    if (o.signal.aborted) {
      await remove();
      o.signal.throwIfAborted();
    }

    o.signal.addEventListener("abort", onAbort);
    try {
      const child = spawn("docker", ["start", "--attach", "--interactive", o.name], { env: dockerEnv(), stdio: "pipe" });
      const ended = new Promise<number>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve(code ?? -1));
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        stderr = (stderr + text).slice(-STDERR_KEPT);
      });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", o.onLine);
      const read = new Promise<void>((resolve) => lines.on("close", resolve));
      child.stdin.on("error", () => {}); // the container may end without reading everything
      child.stdin.end(o.stdin);

      const exitCode = await ended;
      await read;
      o.signal.throwIfAborted();
      return { exitCode, stderr };
    } finally {
      o.signal.removeEventListener("abort", onAbort);
      // It removes itself when it ends. This is for when it never started, or was killed.
      await (removing ?? remove()).catch(() => {});
    }
  }

  async #create(o: ContainerRun): Promise<void> {
    const args = [
      ["create", "--rm", "--interactive", "--init", "--pull", "never"],
      ["--name", o.name, "--label", this.#owner],
      ["--network", NETWORK, "--memory", "6g", "--cpus", "2"],
      ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
      ["--mount", `type=bind,source=${o.workDir},target=/work`, "--workdir", "/work"],
      Object.keys(o.env).flatMap((name) => ["--env", name]),
      [o.image, ...o.command],
    ].flat();
    await exec("docker", args, { env: { ...dockerEnv(), ...o.env } });
  }
}

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { env: dockerEnv(), maxBuffer: 10_000_000 });
  return stdout.trim();
}

/** Only what the docker command needs. Bellhop's own secrets stay out. */
function dockerEnv(): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"];
  return Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
}
