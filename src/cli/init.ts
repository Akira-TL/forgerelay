import * as prompts from "@clack/prompts";
import { publicEndpointUrl } from "../mcp/oauth/public-url.js";
import { normalizeAllowedRootPaths } from "../runtime/config/validation/paths.js";
import {
  detectLauncherCommandShell,
  type CommandShellFamily,
  type CommandShellPreference,
} from "../runtime/shell/command-shell-runtime.js";
import {
  seedShellInstructionFiles,
  shellInstructionFamiliesToSeed,
  type ShellInstructionSeedResult,
} from "../runtime/instructions/shell-instructions.js";
import {
  installManagedLanguageServers,
  installedManagedLanguageServers,
  managedLanguageServerOptions,
  type ManagedLanguageServerId,
} from "../lsp/runtime/managed-language-servers.js";
import {
  generateInstanceId,
  generateOwnerToken,
  loadForgeRelayFiles,
  writeForgeRelayAuth,
  writeForgeRelayConfig,
  type ForgeRelayUserConfig,
} from "../runtime/config/user-config.js";
import {
  DEFAULT_INSTRUCTION_NAMES,
  DEFAULT_SKILL_PATHS,
  DEFAULT_SYSTEM_INSTRUCTIONS_PATH,
  generalConfigDefinition,
} from "../runtime/config/definition/general-config.js";
import { configSchemaId } from "../runtime/config/definition/schema.js";
import { resolveRuntimeConfigFacts } from "../runtime/config/config.js";
import { renderNotices } from "./serve/startup-output.js";
import { inspectInitNotices } from "./serve/startup-notices.js";
import {
  classifyClientFacingBaseUrl,
  compactPublicBaseUrlConfig,
  hasInsecureLanBaseUrl,
  isLoopbackBindAddress,
  normalizePublicBaseUrlsInput,
  SetupCancelledError,
  textPrompt,
  validateHttpsProxyBaseUrls,
  validateLanClientFacingBaseUrls,
  validatePort,
  type SetupNetworkMode,
} from "./setup-support.js";
import {
  commandShellCompatibilityWarning,
  commandShellSetupOptions,
  customPinnedPreference,
  defaultCommandShellSetupChoice,
  followLauncherPreference,
  pinnedFamilyPreference,
  preservePinnedPreference,
  shellFamiliesForCustomSelection,
  type CommandShellSetupChoice,
} from "./shell/setup.js";
import {
  applySetupConfig,
  type AdvancedSetupSelection,
  type AgentContextSetupSelection,
} from "./init/setup-config.js";

function parseSetupList(value: string): string[] {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function validateSetupList(value: string | undefined): string | undefined {
  return value && parseSetupList(value).length > 0 ? undefined : "Enter at least one comma-separated value.";
}

async function showInitNotices(config: ForgeRelayUserConfig, version: string): Promise<void> {
  let stateDir: string;
  try {
    stateDir = resolveRuntimeConfigFacts().stateDir;
  } catch {
    return;
  }
  const notices = await inspectInitNotices(stateDir, version, {
    subagents: config.subagents === true,
    externalProviderSessions: config.externalProviderSessions ?? {},
  });
  if (notices.length > 0) prompts.note(renderNotices(notices).join("\n"), "Notices");
}

export async function runInit({ force, advanced, version }: { force: boolean; advanced: boolean; version: string }): Promise<void> {
  const files = loadForgeRelayFiles();
  if (!force && !advanced && files.configExists && files.authExists) {
    prompts.log.info(`ForgeRelay is already configured at ${files.dir}`);
    prompts.log.info("Run `forgerelay init --force` to update it.");
    await showInitNotices(files.config, version);
    return;
  }

  try {
    prompts.intro("ForgeRelay setup");

    const defaultRoots = files.config.allowedRoots?.join(", ") || process.cwd();
    const rootsAnswer = await textPrompt({
      message: `Where are your projects located? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    });
    const allowedRoots = normalizeAllowedRootPaths(rootsAnswer.split(","));

    const defaultSystemInstructionsPath = files.config.systemInstructionsPath ?? DEFAULT_SYSTEM_INSTRUCTIONS_PATH;
    const systemInstructionsPath = (await textPrompt({
      message: `Which system instruction file should ForgeRelay load? Press Enter to use ${defaultSystemInstructionsPath}`,
      placeholder: defaultSystemInstructionsPath,
      defaultValue: defaultSystemInstructionsPath,
      validate: (value) => value?.trim() ? undefined : "Enter an instruction file path.",
    })).trim();

    const defaultInstructionNames = (files.config.instructionNames ?? DEFAULT_INSTRUCTION_NAMES).join(", ");
    const instructionNames = parseSetupList(await textPrompt({
      message: `Which project instruction filenames should ForgeRelay discover? Press Enter to use ${defaultInstructionNames}`,
      placeholder: defaultInstructionNames,
      defaultValue: defaultInstructionNames,
      validate: validateSetupList,
    }));

    const defaultSkillPaths = (files.config.skillPaths ?? DEFAULT_SKILL_PATHS).join(", ");
    const skillPaths = parseSetupList(await textPrompt({
      message: `Which Skill directories should ForgeRelay scan? Press Enter to use ${defaultSkillPaths}`,
      placeholder: defaultSkillPaths,
      defaultValue: defaultSkillPaths,
      validate: validateSetupList,
    }));
    const contextSelection: AgentContextSetupSelection = {
      systemInstructionsPath,
      instructionNames,
      skillPaths,
    };

    const defaultPort = String(files.config.port ?? 7676);
    const port = advanced
      ? Number(await textPrompt({
          message: `Which local port should ForgeRelay use? Press Enter to use ${defaultPort}`,
          placeholder: defaultPort,
          defaultValue: defaultPort,
          validate: validatePort,
        }))
      : Number(defaultPort);

    const existingPublicBaseUrls = Array.isArray(files.config.publicBaseUrl)
      ? files.config.publicBaseUrl
      : files.config.publicBaseUrl ? [files.config.publicBaseUrl] : [];
    const defaultNetworkMode: SetupNetworkMode = !isLoopbackBindAddress(files.config.host ?? "127.0.0.1")
      ? "lan"
      : existingPublicBaseUrls.some((baseUrl) => new URL(baseUrl).protocol === "https:")
        ? "proxy"
        : "local";
    const selectedMode = await prompts.select({
      message: "How should clients reach this ForgeRelay instance?",
      initialValue: defaultNetworkMode,
      options: [
        {
          value: "local",
          label: "Local only",
          hint: "Bind to loopback; local clients only. Client-facing URL is derived automatically.",
        },
        {
          value: "ssh",
          label: "SSH relay",
          hint: "Bind to loopback; another ForgeRelay reaches it through an SSH tunnel.",
        },
        {
          value: "lan",
          label: "Direct LAN",
          hint: "Bind to 0.0.0.0; clients connect directly over a trusted private LAN.",
        },
        {
          value: "proxy",
          label: "HTTPS reverse proxy / tunnel",
          hint: "Bind to 127.0.0.1; a local trusted proxy publishes the HTTPS endpoint.",
        },
      ],
    });
    if (prompts.isCancel(selectedMode)) throw new SetupCancelledError();
    const networkMode = selectedMode as SetupNetworkMode;

    let publicBaseUrl: ForgeRelayUserConfig["publicBaseUrl"] | undefined;
    let clientFacingBaseUrls = [`http://127.0.0.1:${port}`];

    if (networkMode === "lan" || networkMode === "proxy") {
      const validateBaseUrls = networkMode === "lan"
        ? validateLanClientFacingBaseUrls
        : validateHttpsProxyBaseUrls;
      const existingClientFacing = existingPublicBaseUrls.join(", ");
      const defaultClientFacing = existingClientFacing && validateBaseUrls(existingClientFacing) === undefined
        ? existingClientFacing
        : "";
      if (networkMode === "proxy") {
        prompts.note(
          [
            "The public URL may include a path prefix, for example https://example.com/forgerelay/debug.",
            "That prefix is the deployment route boundary, so MCP, OAuth, health, and App assets are served below it.",
          ].join("\n"),
          "Routed public URL",
        );
      }
      clientFacingBaseUrls = normalizePublicBaseUrlsInput(await textPrompt({
        message: defaultClientFacing
          ? `What client-facing base URLs should clients use? Press Enter to keep ${defaultClientFacing}`
          : networkMode === "lan"
            ? "What direct LAN base URL should clients use?"
            : "What HTTPS public base URL should clients use?",
        placeholder: defaultClientFacing || (networkMode === "lan"
          ? `http://192.168.1.20:${port}`
          : "https://example.com/forgerelay/debug"),
        defaultValue: defaultClientFacing,
        validate: validateBaseUrls,
      }));
      for (const baseUrl of clientFacingBaseUrls) classifyClientFacingBaseUrl(baseUrl);
      if (networkMode === "lan" && hasInsecureLanBaseUrl(clientFacingBaseUrls)) {
        prompts.note(
          [
            "Plain HTTP does not encrypt the ForgeRelay Owner approval flow or MCP bearer tokens.",
            "Use this only on a trusted private LAN. Prefer SSH relay or HTTPS when the network is not fully trusted.",
          ].join("\n"),
          "Unencrypted LAN access",
        );
        const approved = await prompts.confirm({
          message: "Allow unencrypted HTTP access on this private network?",
          initialValue: false,
        });
        if (prompts.isCancel(approved) || approved !== true) throw new SetupCancelledError();
      }
      publicBaseUrl = compactPublicBaseUrlConfig(clientFacingBaseUrls);
    }

    let advancedSelection: AdvancedSetupSelection | undefined;
    let commandShell: CommandShellPreference | undefined = files.config.commandShell;
    let shellInstructionFamilies: ReturnType<typeof shellInstructionFamiliesToSeed> = [];
    let shellInstructions = files.config.shellInstructions ?? false;
    let shellInstructionSeedResults: ShellInstructionSeedResult[] = [];
    if (advanced) {
      const launcherShell = detectLauncherCommandShell();
      const selectedShellChoice = await prompts.select({
        message: "Which command shell should Agent commands and Hooks use?",
        initialValue: defaultCommandShellSetupChoice(files.config.commandShell),
        options: commandShellSetupOptions(process.platform, files.config.commandShell, launcherShell),
      });
      if (prompts.isCancel(selectedShellChoice)) throw new SetupCancelledError();

      const shellChoice = selectedShellChoice as CommandShellSetupChoice;
      if (shellChoice === "follow-launcher") {
        commandShell = followLauncherPreference(files.config.commandShell, launcherShell);
      } else if (shellChoice === "keep-pinned") {
        commandShell = preservePinnedPreference(files.config.commandShell);
      } else if (shellChoice === "custom") {
        const customFamily = await prompts.select({
          message: "Which command language does the custom executable implement?",
          options: shellFamiliesForCustomSelection(),
        });
        if (prompts.isCancel(customFamily)) throw new SetupCancelledError();
        const executable = await textPrompt({
          message: "What is the command-shell executable path?",
          placeholder: process.platform === "win32" ? "D:\\Portable\\PowerShell\\pwsh.exe" : "/opt/custom/bin/zsh",
          defaultValue: "",
          validate: (value) => value?.trim() ? undefined : "Enter an executable path.",
        });
        commandShell = customPinnedPreference(customFamily as CommandShellFamily, executable);
      } else {
        commandShell = pinnedFamilyPreference(shellChoice);
      }

      const shellWarning = commandShellCompatibilityWarning(commandShell.family);
      if (shellWarning) prompts.note(shellWarning, "Command shell compatibility");

      shellInstructionFamilies = shellInstructionFamiliesToSeed(process.platform, commandShell.family);
      if (shellInstructionFamilies.length > 0) {
        const shellInstructionsAnswer = await prompts.confirm({
          message: "Enable ForgeRelay Runtime Shell Instructions for this command shell?",
          initialValue: files.config.shellInstructions === true,
        });
        if (prompts.isCancel(shellInstructionsAnswer)) throw new SetupCancelledError();
        shellInstructions = shellInstructionsAnswer === true;
        if (shellInstructions) {
          shellInstructionSeedResults = await seedShellInstructionFiles({
            configDir: files.dir,
            version,
            families: shellInstructionFamilies,
          });
          const failedShellInstructions = shellInstructionSeedResults.filter((result) => result.status === "failed");
          if (failedShellInstructions.length > 0) {
            prompts.note(
              failedShellInstructions.map((result) =>
                `${result.family}: ${result.error ?? "download failed"}\n${result.sourceUrl}`
              ).join("\n\n"),
              "Shell Instructions unavailable",
            );
          }
        }
      }

      const installedManaged = installedManagedLanguageServers(files.dir);
      const selectedManaged = await prompts.multiselect({
        message: "Which Language Servers should ForgeRelay manage with npm?",
        options: managedLanguageServerOptions(),
        initialValues: installedManaged,
        required: false,
      });
      if (prompts.isCancel(selectedManaged)) throw new SetupCancelledError();
      const managedIds = selectedManaged as ManagedLanguageServerId[];
      const allowAgentInstallAnswer = await prompts.confirm({
        message: "Allow Agents to install or update ForgeRelay-managed Language Servers on demand?",
        initialValue: files.config.allowAgentLanguageServerInstall === true,
      });
      if (prompts.isCancel(allowAgentInstallAnswer)) throw new SetupCancelledError();
      const allowAgentLanguageServerInstall = allowAgentInstallAnswer === true;
      if (managedIds.length > 0) {
        prompts.note(
          [
            "ForgeRelay installs these optional Language Servers into its private config directory, not global npm.",
            "Rust Analyzer, gopls, and clangd remain external toolchain/system installations and are auto-detected when available.",
          ].join("\n"),
          "Managed Language Servers",
        );
        const spinner = prompts.spinner();
        spinner.start("Installing managed Language Servers with npm");
        try {
          const installed = await installManagedLanguageServers(managedIds, files.dir);
          spinner.stop(`Installed ${installed.installed.join(", ")} under ${installed.root}`);
        } catch (error) {
          spinner.stop("Managed Language Server installation failed");
          throw error;
        }
      }
      advancedSelection = {
        port,
        commandShell,
        shellInstructions,
        allowAgentLanguageServerInstall,
      };
    }

    const config = applySetupConfig(files.config, {
      schema: configSchemaId(generalConfigDefinition, "user"),
      allowedRoots,
      network: {
        mode: networkMode,
        ...(publicBaseUrl === undefined ? {} : { publicBaseUrl }),
      },
      context: contextSelection,
      ...(advancedSelection ? { advanced: advancedSelection } : {}),
    });
    const auth = {
      ...files.auth,
      ownerToken: files.auth.ownerToken ?? generateOwnerToken(),
      instanceId: files.auth.instanceId ?? generateInstanceId(),
    };

    const configPath = writeForgeRelayConfig(config);
    const authPath = await writeForgeRelayAuth(auth);
    const bindHost = config.host ?? "127.0.0.1";
    const bindPort = config.port ?? 7676;
    const lines = [
      `Config: ${configPath}`,
      `Auth: ${authPath}`,
      `Bind: http://${bindHost}:${bindPort}`,
      "OAuth mode: Owner-password approval",
      ...(advancedSelection && commandShell
        ? [`Command shell: ${commandShell.mode} ${commandShell.family} (${commandShell.executable})`]
        : []),
      ...(advancedSelection && shellInstructionFamilies.length > 0
        ? [
            `Shell Instructions: ${shellInstructions ? "enabled" : "disabled"}`,
            ...shellInstructionSeedResults.map((result) =>
              `Shell Instructions ${result.family}: ${result.status} (${result.path})`
            ),
          ]
        : []),
      ...clientFacingBaseUrls.map((baseUrl, index) =>
        `${index === 0 ? "Client-facing MCP URL" : "Client-facing MCP alias"}: ${publicEndpointUrl(baseUrl, "mcp").toString()}`
      ),
    ];
    if (networkMode === "ssh") {
      lines.push(`SSH relay: forgerelay auth -J <ssh-host> 127.0.0.1:${bindPort} --ssh-auth`);
    }
    prompts.note(lines.join("\n"), "ForgeRelay configured");
    prompts.note(
      [
        `Owner password: ${auth.ownerToken}`,
        "Use this when ChatGPT or Claude asks you to approve ForgeRelay access.",
        `Stored at: ${authPath}`,
      ].join("\n"),
      "Owner password",
    );
    await showInitNotices(config, version);
    prompts.outro("Run `forgerelay serve` to start the MCP server.");
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");
      return;
    }
    throw error;
  }
}
