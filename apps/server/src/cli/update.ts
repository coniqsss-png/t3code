import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLI_RELEASE_CHANNELS, type CliReleaseChannel } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import {
  findPosixLaunchers,
  generatedWindowsShimTarget,
  launcherOwnsVersionsDir,
  pinnedRuntimeVersionsDir,
  recordPinnedRuntimeLauncher,
  windowsShimTarget,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

export const resolveNewestVersion = Effect.fn("cli.update.resolve_newest")(function* (
  channel: CliReleaseChannel,
  explicitGithubToken?: string | undefined,
  retryCommand?: string | undefined,
) {
  void channel;
  void explicitGithubToken;
  void retryCommand;
  return yield* new CliUpdateError({
    reason: "This build does not check official t3 releases.",
  });
});

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (
  _mirror: { readonly organization: string; readonly feedUrl: string },
  _channel: CliReleaseChannel,
) {
  return yield* new CliUpdateError({
    reason: "This build does not check official t3 releases.",
  });
});

/**
 * Only a launcher that already points into this home's `runtime/versions` tree is touched; a
 * plain copy of the executable, or a launcher for some other install, is left alone. It is
 * recorded before it moves, so prune never meets a repointed launcher it does not know about.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({ reason: `Could not record the t3 launcher at ${launcher}.`, cause }),
      ),
    );

  if (platform === "win32") {
    // A shim written through the physical home still belongs to a home named through a junction.
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    // So does a shim written through a junction to this home.
    const ownsTarget = (candidate: string) =>
      launcherOwnsVersionsDir(path, versionsDir, candidate) ||
      launcherOwnsVersionsDir(path, realVersionsDir, candidate)
        ? Effect.succeed(true)
        : fs.realPath(candidate).pipe(
            Effect.map((real) => launcherOwnsVersionsDir(path, realVersionsDir, real)),
            Effect.orElseSucceed(() => false),
          );
    const repointed: Array<string> = [];
    for (const shimPath of yield* findWindowsShims(input.launchedAs, versionsDir)) {
      const current = yield* fs.readFileString(shimPath).pipe(Effect.option);
      // Only a shim exactly as written; an edited one is the user's own wrapper.
      const quoted = Option.isSome(current) ? generatedWindowsShimTarget(current.value) : undefined;
      if (quoted === undefined || !(yield* ownsTarget(quoted))) continue;
      yield* remember(shimPath);
      yield* fs.writeFileString(shimPath, `@echo off\r\n"${input.targetEntryPath}" %*`).pipe(
        Effect.mapError(
          (cause) =>
            new CliUpdateError({
              reason: `Could not rewrite the t3 launcher at ${shimPath}.`,
              cause,
            }),
        ),
      );
      repointed.push(shimPath);
    }
    return Option.fromNullishOr(repointed[0]);
  }

  // argv0 names the runtime, not the script that ran it, so repoint every one that runs it.
  const launchers = yield* findPosixLaunchers({ launchedAs: input.launchedAs, versionsDir });
  for (const launcher of launchers) {
    yield* remember(launcher);
    yield* writePosixLauncher({
      launcher,
      executable: input.targetEntryPath,
      exclusive: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not repoint the t3 launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
  }
  return Option.fromNullishOr(launchers[0]);
});

/** Windows executables see their own path, so locate the installer shims by matching their target. */
const findWindowsShims = Effect.fn("cli.update.find_windows_shims")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const candidates = [
    ...(environment["T3CODE_INSTALL_BIN_DIR"] ? [environment["T3CODE_INSTALL_BIN_DIR"]] : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ]
    .filter((entry) => entry.trim().length > 0)
    .map((directory) => ({
      shimPath: path.join(directory, "t3.cmd"),
      parseTarget: windowsShimTarget,
    }));
  if (versionsDir !== undefined) {
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const shimPath of recorded.split(/\r?\n/)) {
      if (path.isAbsolute(shimPath) && path.basename(shimPath).toLowerCase() === "t3.cmd") {
        candidates.push({ shimPath, parseTarget: generatedWindowsShimTarget });
      }
    }
  }
  const shims: Array<string> = [];
  const seen = new Set<string>();
  for (const { shimPath, parseTarget } of candidates) {
    const key = path.resolve(shimPath).toLowerCase();
    if (seen.has(key)) continue;
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = parseTarget(contents.value);
    if (
      target !== undefined &&
      path.resolve(target).toLowerCase() === path.resolve(executablePath).toLowerCase()
    ) {
      seen.add(key);
      shims.push(shimPath);
    }
  }
  return shims;
});

/** The first of {@link findWindowsShims}: the shim a user most likely ran. */
export const findWindowsShim = (executablePath: string, versionsDir?: string) =>
  findWindowsShims(executablePath, versionsDir).pipe(Effect.map((shims) => shims[0]));

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      "Release channel to follow. Defaults to the channel this t3 was published on.",
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  githubToken: Flag.String("github-token").pipe(
    Flag.withDescription(
      "GitHub token for listing and downloading unlisted preview releases. Defaults to GH_TOKEN or GITHUB_TOKEN.",
    ),
    Flag.optional,
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    "Download a newer t3 and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        githubToken: Option.getOrUndefined(flags.githubToken),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(CliService.layer(config), ProcessRunner.layer, ManagedPolicy.layer),
        ),
      );
    }),
  ),
);

export const runUpdate = Effect.fn("cli.update.run")(function* (_input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly githubToken?: string | undefined;
}) {
  return yield* new CliUpdateError({
    reason: "This build does not download official t3 releases.",
  });
});
