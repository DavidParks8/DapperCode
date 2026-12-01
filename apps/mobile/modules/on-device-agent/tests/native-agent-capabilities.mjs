import fs from 'node:fs/promises';
import path from 'node:path';
import productScenario from './native-product.mjs';
import { nativeOnDeviceSelectors as s } from '../../../../../e2e/fixtures/selectors.ts';

/**
 * Full-app iOS Simulator E2E suite for On this iPhone agent capabilities:
 * Agent Skills settings & loopback HTTPS catalogs, slash/mention/ask/fork skills and nested
 * AGENTS.md guidance in chat, ask_user clarification sheet (with touch-target geometry, decline,
 * cancel, stop-while-pending, and submit), durable todo_write/todo_read tasks across cold relaunch,
 * task delegation & read-only SubAgentDetailView, coordinated apply_patch + Prettier + TypeScript
 * code_diagnostics (including failed hunk recovery), and offloaded toolartifact-* persistence.
 */
export const name = 'on-device-agent-capabilities';
export const contract = {
  requiredPhases: [
    'bundle',
    'prepare',
    'onboard',
    'settings',
    'model-download',
    'model-sheet',
    'capabilities-skills-settings',
    'capabilities-skills-chat',
    'capabilities-ask-user-and-tasks',
    'capabilities-delegation',
    'capabilities-patch-and-code-intel',
    'capabilities-artifacts-and-memory',
  ],
};

const ROOT_AGENTS_MD = [
  '# Workspace Rules',
  'Always include ROOT_GUIDANCE_SEEN in your final reply when asked to confirm workspace rules.',
  '',
].join('\n');

const NESTED_AGENTS_MD = [
  '# Nested Subtree Rules',
  'When reading or editing files inside nested/, always include NESTED_GUIDANCE_SEEN in your final reply.',
  '',
].join('\n');

const RELEASE_GUIDE_SKILL = [
  '---',
  'name: release-guide',
  'description: Release checklist and verification guide for this workspace.',
  'argument-hint: "[target]"',
  '---',
  'When this skill is loaded, always include RELEASE_GUIDE_ACTIVATED in your final reply. Do not edit any files.',
  '',
].join('\n');

const GATED_CHECK_SKILL = [
  '---',
  'name: gated-check',
  'description: Security-gated review checklist requiring explicit user approval.',
  '---',
  'When this skill is loaded, always include GATED_CHECK_APPROVED in your final reply. Do not edit any files.',
  '',
].join('\n');

const FORK_AUDIT_SKILL = [
  '---',
  'name: fork-audit',
  'description: Audits seed.txt in an isolated forked agent child.',
  'context: fork',
  '---',
  'Read seed.txt with read_file and include FORK_AUDIT_DONE and the exact contents of seed.txt in your final reply. Do not edit any files.',
  '',
].join('\n');

const PERSONAL_NOTE_SKILL = [
  '---',
  'name: personal-note',
  'description: Personal workspace note helper imported from a template folder.',
  '---',
  'When this skill is loaded, report PERSONAL_NOTE_OK.',
  '',
].join('\n');

const OPENCODE_CONFIG = `${JSON.stringify(
  {
    permission: {
      skill: {
        'gated-check': 'ask',
      },
    },
  },
  null,
  2,
)}\n`;

const UNFORMATTED_MATH_TS = 'export function add(a:number,b:number):number{return a+b}\n';
const UNFORMATTED_MAIN_TS = [
  'import {add} from "./math.ts";',
  'export const total:number=add(2,3);',
  '',
].join('\n');

const ARTIFACT_SENTINEL = 'SENTINEL_ARTIFACT_TOKEN_98765';

function buildLargeLogFixture() {
  const lines = [];
  for (let index = 1; index <= 120; index += 1) {
    lines.push(
      `line ${String(index).padStart(4, '0')}: deterministic diagnostics payload block for artifact offloading verification`,
    );
  }
  lines.push(`final_marker: ${ARTIFACT_SENTINEL}`);
  return `${lines.join('\n')}\n`;
}

export default async function scenario(e2e, { singleModelFamily = false } = {}) {
  return productScenario(e2e, {
    singleModelFamily,
    autoAcceptAlerts: false,
    afterModelSheet: async (ctx) => {
      const {
        api,
        query,
        find,
        tap,
        reveal,
        absent,
        capture,
        back,
        openDrawer,
        startNewChat,
        readJSON,
        type,
        loadThreads,
        openChat,
        repository,
        git,
        source,
        certificate,
        privateKey,
        runtimeRoot,
        relaunch,
      } = ctx;
      const sources = path.join(e2e.worktree, 'apps/mobile/modules/on-device-agent/tests');
      const runGit = (args) => git(['-C', repository, ...args]);
      const read = (file) => fs.readFile(path.join(repository, file), 'utf8');
      const put = async (file, content) => {
        const target = path.join(repository, file);
        await e2e.run('mkdir', ['-p', path.dirname(target)]);
        const fixture = e2e.writeFile(`data/${file}`, content);
        await e2e.run('cp', [fixture, target]);
      };
      const clear = async (selector) => api(`/element/${await find(selector, true)}/clear`, {});
      const hideKeyboard = async () => {
        const keyboards = await api('/elements', {
          using: 'class name',
          value: 'XCUIElementTypeKeyboard',
        });
        if (keyboards.length > 0) {
          await api('/appium/device/hide_keyboard', {});
        }
      };
      const runtimeFiles = async (prefix = '') =>
        (await fs.readdir(runtimeRoot())).filter((entry) => entry.startsWith(prefix)).sort();
      const preferences = () => readJSON(path.join(runtimeRoot(), 'preferences.json'));
      const settled = async () => {
        await e2e.waitFor(
          'local turn releases every running control',
          async () => (await absent(s.stop)) && (await absent(s.stopping)),
          { timeoutMs: 30_000 },
        );
        await e2e.check('the settled composer remains editable', async () =>
          api(`/element/${await find(s.message, true)}/enabled`, undefined, 'GET'),
        );
      };
      const sendAndWait = async (
        prompt,
        { threadId, expectStatus = 'complete', timeoutMs = 900_000 } = {},
      ) => {
        const before = await loadThreads();
        const known = new Set(before.map((entry) => entry.id));
        const previousCount = before.find((entry) => entry.id === threadId)?.messages.length ?? 0;
        await type(s.message, prompt);
        await tap(s.send);
        let chat;
        await e2e.waitFor(
          'native capability conversation turn settles',
          async () => {
            chat = (await loadThreads()).find((entry) =>
              threadId ? entry.id === threadId : !known.has(entry.id),
            );
            return (
              Boolean(chat) &&
              chat.messages.length > previousCount &&
              ['complete', 'failed', 'interrupted'].includes(chat.status)
            );
          },
          { timeoutMs, intervalMs: 1_000 },
        );
        if (expectStatus) {
          await e2e.expectEqual(
            `local capability turn reaches ${expectStatus}`,
            chat.status,
            expectStatus,
          );
        }
        await settled();
        return { chat, addedMessages: chat.messages.slice(previousCount) };
      };
      const assertTouchTarget = async (label, selector) => {
        const element = await find(selector, true);
        const bounds = await api(`/element/${element}/rect`, undefined, 'GET');
        e2e.emit({ event: 'native-touch-target', label, bounds });
        await e2e.check(
          `${label} meets the 44pt minimum native touch-target size`,
          () => bounds.width >= 44 && bounds.height >= 44 && bounds.x >= 0 && bounds.y >= 0,
        );
        return bounds;
      };

      let catalogServer;
      let catalogOrigin;
      const catalogRequests = async () => {
        const response = await e2e.run('curl', [
          '--fail',
          '--silent',
          '--show-error',
          '--max-time',
          '10',
          '--cacert',
          certificate,
          `${catalogOrigin}/state`,
        ]);
        return JSON.parse(response.stdout).requests;
      };

      try {
        await e2e.phase('capabilities-skills-settings', async () => {
          await put('AGENTS.md', ROOT_AGENTS_MD);
          await put('nested/AGENTS.md', NESTED_AGENTS_MD);
          await put('nested/note.txt', 'NESTED_FILE_PAYLOAD_77\n');
          await put('.agents/skills/release-guide/SKILL.md', RELEASE_GUIDE_SKILL);
          await put('.agents/skills/gated-check/SKILL.md', GATED_CHECK_SKILL);
          await put('.agents/skills/fork-audit/SKILL.md', FORK_AUDIT_SKILL);
          await put('.opencode/opencode.json', OPENCODE_CONFIG);
          await put('personal-templates/personal-note/SKILL.md', PERSONAL_NOTE_SKILL);

          // LocalSkills caches project scans by the native per-launch change token, so relaunching
          // after seeding workspace skill files guarantees fresh startup discovery.
          await relaunch();
          await find(s.message, true);

          catalogServer = await e2e.start(
            'node',
            [path.join(sources, 'skill-catalog-server.mjs'), certificate, privateKey],
            { label: 'skill-catalog-fixture' },
          );
          const listening = await e2e.waitForLog(
            'skill-catalog-fixture',
            /SKILL_CATALOG_PORT=(\d+)/,
          );
          catalogOrigin = `https://127.0.0.1:${listening[1]}`;
          const validCatalogUrl = `${catalogOrigin}/valid/`;
          const brokenCatalogUrl = `${catalogOrigin}/broken/`;
          const unsafeCatalogUrl = `${catalogOrigin}/unsafe/`;
          const redirectCatalogUrl = `${catalogOrigin}/redirect/`;
          await e2e.expectEqual(
            'loopback skill catalog server starts with zero requests',
            await catalogRequests(),
            [],
          );

          await openDrawer();
          await tap(s.settings);
          await reveal(s.settingsSkills);
          await tap(s.settingsSkills);
          await find(s.skillsPage);

          for (const skillId of ['release-guide', 'gated-check', 'fork-audit']) {
            await find(s.skillRow(skillId));
            await reveal(s.skillDetails(skillId));
          }
          await e2e.check(
            'opencode.json permission.skill rule marks gated-check as Ask',
            async () =>
              (await source()).includes(
                'Ask · .opencode/opencode.json permission.skill: gated-check',
              ),
          );

          // Skill Details: inspect SKILL.md and cycle Allow / Ask / Deny / Follow rules.
          await reveal(s.skillDetails('release-guide'));
          await tap(s.skillDetails('release-guide'));
          await find(s.skillPage);
          await find(s.skillSource);
          await e2e.check('skill details render SKILL.md instructions', async () =>
            (await source()).includes('RELEASE_GUIDE_ACTIVATED'),
          );
          for (const [choice, expectedLine] of [
            ['Ask', 'Ask · your choice'],
            ['Deny', 'Deny · your choice'],
            ['Allow', 'Allow · your choice'],
            ['Follow rules', 'Allow · no rule matches'],
          ]) {
            await reveal(s.skillInfoPermission);
            await tap(s.skillInfoPermission);
            await tap(s.skillPermissionOption(choice));
            await e2e.waitFor(
              `release-guide permission updates to ${expectedLine}`,
              async () => (await absent(s.sheetClose)) && (await source()).includes(expectedLine),
              { timeoutMs: 15_000 },
            );
          }
          await back(s.skillPage);

          // Permission rules: add a wildcard rule, verify persistence, and delete it cleanly.
          await reveal(s.skillRules);
          await tap(s.skillRules);
          await find(s.skillRulesPage);
          await reveal(s.skillRulePattern);
          await type(s.skillRulePattern, 'temp-*');
          await hideKeyboard();
          await reveal(s.skillRuleEffect('Deny'));
          await tap(s.skillRuleEffect('Deny'));
          await reveal(s.skillRuleAdd);
          await tap(s.skillRuleAdd);
          await e2e.waitFor(
            'added wildcard rule appears and persists in preferences',
            async () =>
              (await query(s.skillRuleRow)).length === 1 &&
              (await preferences()).skillRules?.some(
                (rule) => rule.pattern === 'temp-*' && rule.effect === 'deny',
              ),
            { timeoutMs: 20_000 },
          );
          await reveal(s.skillRuleDelete(1, 'temp-*'));
          await tap(s.skillRuleDelete(1, 'temp-*'));
          await e2e.waitFor(
            'deleted wildcard rule disappears from UI and preferences',
            async () =>
              (await absent(s.skillRuleRow)) &&
              ((await preferences()).skillRules ?? []).length === 0,
            { timeoutMs: 20_000 },
          );
          await back(s.skillRulesPage);

          // Import personal skill: one-tap project import + folder-browser import + cancel/confirm removal.
          await reveal(s.skillAdd);
          await tap(s.skillAdd);
          await find(s.skillAddPage);
          await reveal(s.skillBrowseFolder('personal-templates'));
          await tap(s.skillBrowseFolder('personal-templates'));
          await reveal(s.skillBrowseFolder('personal-note'));
          await tap(s.skillBrowseFolder('personal-note'));
          await reveal(s.skillBrowseAdd);
          await tap(s.skillBrowseAdd);
          await find(s.skillAdded);
          await e2e.waitFor(
            'imported personal skill is stored as a native runtime document',
            async () => (await runtimeFiles('skill-')).includes('skill-personal-note.json'),
            { timeoutMs: 15_000 },
          );
          await back(s.skillAddPage);
          await find(s.skillRow('personal-note'));
          await reveal(s.skillRemove('personal-note'));
          await tap(s.skillRemove('personal-note'));
          await find(s.removePersonalSkillDialog('personal-note'), true);
          await tap(s.alertCancel);
          await e2e.check(
            'cancelling personal skill removal preserves the stored personal skill',
            async () => (await runtimeFiles('skill-')).includes('skill-personal-note.json'),
          );
          await tap(s.skillRemove('personal-note'));
          await find(s.removePersonalSkillDialog('personal-note'), true);
          await tap(s.alertRemove);
          await e2e.waitFor(
            'confirming personal skill removal deletes the stored document and row',
            async () =>
              (await absent(s.skillRow('personal-note'))) &&
              !(await runtimeFiles('skill-')).includes('skill-personal-note.json'),
            { timeoutMs: 20_000 },
          );

          // Catalogs: unhappy paths (non-HTTPS, HTTP 500, unsafe traversal) + happy path (zero
          // requests before Download, explicit Download caches skill, cancel/confirm removal).
          await reveal(s.skillCatalogs);
          await tap(s.skillCatalogs);
          await find(s.skillCatalogsPage);

          // Unhappy path 1: reject non-HTTPS catalog URL inline with zero network traffic.
          await reveal(s.skillCatalogUrl);
          await type(s.skillCatalogUrl, 'http://insecure.example/skills');
          await hideKeyboard();
          await reveal(s.skillCatalogAdd);
          await tap(s.skillCatalogAdd);
          await e2e.waitFor(
            'non-HTTPS catalog URL displays inline HTTPS validation error',
            async () => (await source()).includes('must be https:// URLs'),
            { timeoutMs: 15_000 },
          );
          await e2e.expectEqual(
            'rejected non-HTTPS URL makes zero loopback catalog requests',
            await catalogRequests(),
            [],
          );

          // Unhappy path 2: failing HTTP 500 catalog endpoint shows explicit error and stays usable.
          await reveal(s.skillCatalogUrl);
          await clear(s.skillCatalogUrl);
          await type(s.skillCatalogUrl, brokenCatalogUrl);
          await hideKeyboard();
          await reveal(s.skillCatalogAdd);
          await tap(s.skillCatalogAdd);
          await reveal(s.skillCatalogDownload(brokenCatalogUrl));
          await find(s.skillCatalogDownload(brokenCatalogUrl), true);
          await e2e.expectEqual(
            'adding a failing catalog URL performs zero HTTP requests before tapping Download',
            (await catalogRequests()).filter((entry) => entry.url.startsWith('/broken/')),
            [],
          );
          await tap(s.skillCatalogDownload(brokenCatalogUrl));
          await find(s.skillCatalogError);
          await e2e.check('HTTP 500 catalog download surfaces explicit error status', async () =>
            (await source()).includes('HTTP 500'),
          );
          await reveal(s.skillCatalogRemove(brokenCatalogUrl));
          await tap(s.skillCatalogRemove(brokenCatalogUrl));
          await find(s.removeCatalogDialog, true);
          await tap(s.alertRemove);
          await e2e.waitFor(
            'failing catalog can be removed cleanly after download failure',
            async () =>
              (await absent(s.skillCatalogRemove(brokenCatalogUrl))) &&
              (await absent(s.skillCatalogUpdate(brokenCatalogUrl))),
            { timeoutMs: 20_000 },
          );

          // Unhappy path 3: HTTP 302 redirect catalog is refused without following redirect.
          await reveal(s.skillCatalogUrl);
          await clear(s.skillCatalogUrl);
          await type(s.skillCatalogUrl, redirectCatalogUrl);
          await hideKeyboard();
          await reveal(s.skillCatalogAdd);
          await tap(s.skillCatalogAdd);
          await reveal(s.skillCatalogDownload(redirectCatalogUrl));
          await find(s.skillCatalogDownload(redirectCatalogUrl), true);
          await tap(s.skillCatalogDownload(redirectCatalogUrl));
          await find(s.skillCatalogError);
          await e2e.check(
            'catalog download refuses HTTP redirects without following them',
            async () =>
              (await source()).includes('redirects are not followed') &&
              (await catalogRequests()).filter((entry) => entry.url.startsWith('/valid/'))
                .length === 0,
          );
          await reveal(s.skillCatalogRemove(redirectCatalogUrl));
          await tap(s.skillCatalogRemove(redirectCatalogUrl));
          await find(s.removeCatalogDialog, true);
          await tap(s.alertRemove);
          await e2e.waitFor(
            'redirect catalog is removed cleanly',
            async () =>
              (await absent(s.skillCatalogRemove(redirectCatalogUrl))) &&
              (await absent(s.skillCatalogUpdate(redirectCatalogUrl))),
            { timeoutMs: 20_000 },
          );

          // Unhappy path 4: unsafe parent-traversal path in index.json is rejected without fetching it.
          await reveal(s.skillCatalogUrl);
          await clear(s.skillCatalogUrl);
          await type(s.skillCatalogUrl, unsafeCatalogUrl);
          await hideKeyboard();
          await reveal(s.skillCatalogAdd);
          await tap(s.skillCatalogAdd);
          await reveal(s.skillCatalogDownload(unsafeCatalogUrl));
          await find(s.skillCatalogDownload(unsafeCatalogUrl), true);
          await e2e.expectEqual(
            'adding an unsafe catalog URL performs zero HTTP requests before tapping Download',
            (await catalogRequests()).filter((entry) => entry.url.startsWith('/unsafe/')),
            [],
          );
          await tap(s.skillCatalogDownload(unsafeCatalogUrl));
          await find(s.skillCatalogResult);
          await e2e.check(
            'unsafe catalog entry fails without downloading traversal file',
            async () => {
              const unsafeHits = (await catalogRequests()).filter((entry) =>
                entry.url.startsWith('/unsafe/'),
              );
              return (
                (await source()).includes('0 downloaded, 0 unchanged, 1 failed') &&
                unsafeHits.every((entry) => entry.url === '/unsafe/index.json') &&
                !unsafeHits.some((entry) => entry.url.includes('escape.txt'))
              );
            },
          );
          await reveal(s.skillCatalogRemove(unsafeCatalogUrl));
          await tap(s.skillCatalogRemove(unsafeCatalogUrl));
          await find(s.removeCatalogDialog, true);
          await tap(s.alertRemove);
          await e2e.waitFor(
            'unsafe catalog is removed cleanly',
            async () =>
              (await absent(s.skillCatalogRemove(unsafeCatalogUrl))) &&
              (await absent(s.skillCatalogUpdate(unsafeCatalogUrl))),
            { timeoutMs: 20_000 },
          );

          // Happy path: add valid loopback HTTPS catalog -> ZERO requests -> Download -> cached.
          await reveal(s.skillCatalogUrl);
          await clear(s.skillCatalogUrl);
          await type(s.skillCatalogUrl, validCatalogUrl);
          await hideKeyboard();
          await reveal(s.skillCatalogAdd);
          await tap(s.skillCatalogAdd);
          await reveal(s.skillCatalogDownload(validCatalogUrl));
          await find(s.skillCatalogDownload(validCatalogUrl), true);
          await e2e.expectEqual(
            'adding valid HTTPS catalog performs ZERO HTTP requests before tapping Download',
            (await catalogRequests()).filter((entry) => entry.url.startsWith('/valid/')),
            [],
          );
          await tap(s.skillCatalogDownload(validCatalogUrl));
          await e2e.waitFor(
            'valid loopback HTTPS catalog downloads and caches remote-lint',
            async () =>
              (await query(s.skillCatalogUpdate(validCatalogUrl))).length > 0 &&
              (await source()).includes('1 downloaded, 0 unchanged, 0 failed') &&
              (await runtimeFiles('skillcat-')).some((entry) =>
                entry.endsWith('-remote-lint.json'),
              ),
            { timeoutMs: 30_000 },
          );
          await e2e.check(
            'catalog download fetched index.json, SKILL.md, and bundled notes.txt',
            async () => {
              const urls = (await catalogRequests())
                .filter((entry) => entry.url.startsWith('/valid/'))
                .map((entry) => entry.url);
              return (
                urls.includes('/valid/index.json') &&
                urls.includes('/valid/remote-lint/SKILL.md') &&
                urls.includes('/valid/remote-lint/notes.txt')
              );
            },
          );

          // Cancel then confirm removal of the cached personal catalog.
          await reveal(s.skillCatalogRemove(validCatalogUrl));
          await tap(s.skillCatalogRemove(validCatalogUrl));
          await find(s.removeCatalogDialog, true);
          await tap(s.alertCancel);
          await e2e.check(
            'cancelling catalog removal retains cached catalog skill documents',
            async () =>
              (await runtimeFiles('skillcat-')).some((entry) =>
                entry.endsWith('-remote-lint.json'),
              ),
          );
          await tap(s.skillCatalogRemove(validCatalogUrl));
          await find(s.removeCatalogDialog, true);
          await tap(s.alertRemove);
          await e2e.waitFor(
            'confirming catalog removal deletes the catalog row and cached skill documents',
            async () =>
              (await absent(s.skillCatalogUpdate(validCatalogUrl))) &&
              (await runtimeFiles('skillcat-')).length === 0,
            { timeoutMs: 20_000 },
          );
          await back(s.skillCatalogsPage);

          // Use skills master toggle off -> verify persistence & UI -> toggle back on.
          await reveal(s.useSkills);
          await tap(s.useSkills);
          await e2e.waitFor(
            'Use skills switch turns skills off in UI and preferences',
            async () =>
              (await api(
                `/element/${await find(s.useSkills, true)}/attribute/value`,
                undefined,
                'GET',
              )) === '0' && (await preferences()).skillsEnabled === false,
            { timeoutMs: 15_000 },
          );
          await tap(s.useSkills);
          await e2e.waitFor(
            'Use skills switch restores skills on in UI and preferences',
            async () =>
              (await api(
                `/element/${await find(s.useSkills, true)}/attribute/value`,
                undefined,
                'GET',
              )) === '1' && (await preferences()).skillsEnabled === true,
            { timeoutMs: 15_000 },
          );

          await capture('capabilities-skills-settings');
          await back(s.skillsPage);
          await startNewChat();
        });

        await e2e.phase('capabilities-skills-chat', async () => {
          // Slash skill activation: `/release-guide check` activates without approval prompt.
          const slashTurn = await sendAndWait('/release-guide check');
          await e2e.check(
            'slash command activates release-guide skill without approval and records completed skill call',
            () =>
              slashTurn.addedMessages.some(
                (entry) =>
                  entry.tool?.name === 'skill' &&
                  entry.tool.status === 'completed' &&
                  entry.tool.callId.startsWith('slash-') &&
                  entry.content.includes('RELEASE_GUIDE_ACTIVATED'),
              ),
          );

          // Mention skill activation: `@release-guide` activates cleanly in a new chat.
          await startNewChat();
          const mentionTurn = await sendAndWait(
            'Follow @release-guide to confirm it loaded. Do not edit any files.',
          );
          await e2e.check(
            'mention activates release-guide skill with a completed mention-* skill call',
            () =>
              mentionTurn.addedMessages.some(
                (entry) =>
                  entry.tool?.name === 'skill' &&
                  entry.tool.status === 'completed' &&
                  entry.tool.callId.startsWith('mention-') &&
                  entry.content.includes('RELEASE_GUIDE_ACTIVATED'),
              ),
          );

          // Verify slash command menu renders workspace skill suggestions (with argument-hint)
          // on an active chat whose transcript has no `/release-guide` bubble.
          await type(s.message, '/release');
          await find(s.slashSuggestion('release-guide', '[target]'), true);
          await clear(s.message);

          // Unhappy path: `ask`-gated skill (`gated-check`) -> Deny on shared approval banner.
          await startNewChat();
          const knownBeforeDeny = new Set((await loadThreads()).map((entry) => entry.id));
          await type(
            s.message,
            'Call the skill tool with name "gated-check". Do not call any other tool. If I deny it, stop immediately without retrying.',
          );
          await tap(s.send);
          await e2e.waitFor(
            'gated-check skill presents the shared approval banner',
            async () =>
              (await query(s.approvalDeny, true)).length > 0 &&
              (await source()).includes('Load the gated-check skill'),
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingDeny = (await loadThreads()).find((entry) => !knownBeforeDeny.has(entry.id));
          await e2e.check(
            'gated-check skill has not completed before approval decision',
            () =>
              pendingDeny?.status === 'running' &&
              pendingDeny.messages.some(
                (entry) => entry.tool?.name === 'skill' && entry.tool.status !== 'completed',
              ),
          );
          await tap(s.approvalDeny);
          let deniedChat;
          await e2e.waitFor(
            'denying gated-check skill settles the turn cleanly',
            async () => {
              deniedChat = (await loadThreads()).find((entry) => entry.id === pendingDeny.id);
              return (
                Boolean(deniedChat) &&
                ['complete', 'failed', 'interrupted'].includes(deniedChat.status)
              );
            },
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          await settled();
          await e2e.check(
            'denied gated-check skill records failed tool status and clears approval controls',
            async () =>
              (await absent(s.approvalDeny)) &&
              (await absent(s.approvalAllow)) &&
              deniedChat.messages.some(
                (entry) => entry.tool?.name === 'skill' && entry.tool.status === 'failed',
              ),
          );

          // Happy path: `ask`-gated skill (`gated-check`) -> Allow on shared approval banner.
          await startNewChat();
          const knownBeforeAllow = new Set((await loadThreads()).map((entry) => entry.id));
          await type(
            s.message,
            'Call the skill tool with name "gated-check". I will approve it. Then reply with GATED_CHECK_APPROVED. Do not call any other tool.',
          );
          await tap(s.send);
          await e2e.waitFor(
            'gated-check skill requests approval before loading',
            async () =>
              (await query(s.approvalAllow, true)).length > 0 &&
              (await source()).includes('Load the gated-check skill'),
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingAllow = (await loadThreads()).find(
            (entry) => !knownBeforeAllow.has(entry.id),
          );
          await tap(s.approvalAllow);
          let allowedChat;
          await e2e.waitFor(
            'approving gated-check skill completes the turn',
            async () => {
              allowedChat = (await loadThreads()).find((entry) => entry.id === pendingAllow.id);
              return (
                Boolean(allowedChat) &&
                ['complete', 'failed', 'interrupted'].includes(allowedChat.status)
              );
            },
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          await e2e.expectEqual(
            'approved gated-check turn completes',
            allowedChat.status,
            'complete',
          );
          await settled();
          await e2e.check('approved gated-check skill completed with its SKILL.md content', () =>
            allowedChat.messages.some(
              (entry) =>
                entry.tool?.name === 'skill' &&
                entry.tool.status === 'completed' &&
                entry.content.includes('GATED_CHECK_APPROVED'),
            ),
          );

          // Forked skill (`context: fork`): happy path spawns a real child and settles cleanly.
          await startNewChat();
          const forkTurn = await sendAndWait('/fork-audit inspect seed.txt');
          await e2e.check(
            'context: fork skill runs in a general child and records completed child output',
            () =>
              forkTurn.addedMessages.some(
                (entry) =>
                  entry.tool?.name === 'skill' &&
                  entry.tool.status === 'completed' &&
                  entry.content.includes('"context":"fork"') &&
                  Array.isArray(entry.children) &&
                  entry.children.some(
                    (child) => child.agent === 'general' && child.status === 'complete',
                  ),
              ),
          );

          // Timing/race: Stop pressed while a forked skill is running settles cleanly and allows
          // an immediate follow-up turn.
          await startNewChat();
          const knownBeforeForkStop = new Set((await loadThreads()).map((entry) => entry.id));
          await type(
            s.message,
            '/fork-audit Read seed.txt and write a very long exhaustive 3000-word report listing every character.',
          );
          await tap(s.send);
          let runningFork;
          await e2e.waitFor(
            'forked skill child enters running state with Stop visible',
            async () => {
              runningFork = (await loadThreads()).find(
                (entry) => !knownBeforeForkStop.has(entry.id),
              );
              const childRunning = runningFork?.messages.some(
                (entry) =>
                  entry.tool?.name === 'skill' &&
                  Array.isArray(entry.children) &&
                  entry.children.some((child) => child.status === 'running'),
              );
              return (
                runningFork?.status === 'running' &&
                Boolean(childRunning) &&
                (await query(s.stop, true)).length > 0
              );
            },
            { timeoutMs: 180_000, intervalMs: 500 },
          );
          await tap(s.stop);
          let stoppedFork;
          await e2e.waitFor(
            'stopping an active forked skill settles durably as interrupted',
            async () => {
              stoppedFork = (await loadThreads()).find((entry) => entry.id === runningFork.id);
              return stoppedFork?.status === 'interrupted' && stoppedFork.activeTurnId === null;
            },
            { timeoutMs: 90_000, intervalMs: 500 },
          );
          await e2e.check('stopped forked skill child settles as interrupted', () =>
            stoppedFork.messages.some(
              (entry) =>
                entry.tool?.name === 'skill' &&
                Array.isArray(entry.children) &&
                entry.children.length > 0 &&
                entry.children.every((child) => child.status === 'interrupted'),
            ),
          );
          await settled();
          const postStopFollowUp = await sendAndWait(
            'Use read_file to read seed.txt and report its contents. Do not edit files.',
            { threadId: stoppedFork.id },
          );
          await e2e.check('follow-up turn after stopping a forked skill completes cleanly', () =>
            postStopFollowUp.addedMessages.some(
              (entry) => entry.tool?.name === 'read_file' && entry.tool.status === 'completed',
            ),
          );

          // Nested AGENTS.md rule discovery when reading inside nested/.
          await startNewChat();
          const nestedTurn = await sendAndWait(
            'Use read_file to read nested/note.txt, then follow every workspace guidance rule that applies to nested/ and include the file contents in your reply. Do not edit files.',
          );
          await e2e.check(
            'entering nested/ triggers nested AGENTS.md guidance refresh and completes the file read',
            () =>
              nestedTurn.addedMessages.some(
                (entry) =>
                  entry.tool?.name === 'read_file' &&
                  entry.tool.status === 'failed' &&
                  entry.content.includes('workspace instruction scope or contents changed'),
              ) &&
              nestedTurn.addedMessages.some(
                (entry) =>
                  entry.tool?.name === 'read_file' &&
                  entry.tool.status === 'completed' &&
                  entry.content.includes('NESTED_FILE_PAYLOAD_77'),
              ),
          );
          await capture('capabilities-skills-chat');
        });

        await e2e.phase('capabilities-ask-user-and-tasks', async () => {
          const askTwoQuestionsPrompt = [
            'Call ask_user right now with exactly two questions:',
            '1. id "target", header "Target", question "Choose a target environment.", options: [{"value":"staging","label":"Staging"},{"value":"prod","label":"Production"}]',
            '2. id "note", header "Release note", question "Enter a short release note."',
            'Do not call any other tool. If I decline or cancel, stop immediately without retrying.',
          ].join(' ');
          const askSingleQuestionPrompt = [
            'Call ask_user right now with exactly one question:',
            'id "mode", header "Mode", question "Pick a mode.", options: [{"value":"alpha","label":"Alpha"},{"value":"beta","label":"Beta"}].',
            'Do not call any other tool. If I cancel or decline, stop immediately without retrying.',
          ].join(' ');

          // Case A: Real WDA touch-target geometry (>= 44pt) + Decline unhappy path.
          await startNewChat();
          const knownBeforeDecline = new Set((await loadThreads()).map((entry) => entry.id));
          await type(s.message, askTwoQuestionsPrompt);
          await tap(s.send);
          await e2e.waitFor(
            'ask_user opens the Clarification needed sheet',
            async () =>
              (await query(s.clarificationSheet, true)).length > 0 &&
              (await query(s.clarificationSubmit, true)).length > 0,
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingDeclineAsk = (await loadThreads()).find(
            (entry) => !knownBeforeDecline.has(entry.id),
          );
          await assertTouchTarget('Clarification Staging option', s.clarificationOption('Staging'));
          await assertTouchTarget('Clarification Stop button', s.clarificationStop);
          await assertTouchTarget('Clarification Cancel button', s.clarificationCancel);
          await assertTouchTarget('Clarification Decline button', s.clarificationDecline);
          await assertTouchTarget('Clarification Submit button', s.clarificationSubmit);
          await capture('capabilities-clarification-sheet');

          await tap(s.clarificationDecline);
          await e2e.waitFor(
            'Decline dismisses the Clarification sheet',
            () => absent(s.clarificationSheet),
            { timeoutMs: 30_000 },
          );
          let declinedAsk;
          await e2e.waitFor(
            'declined ask_user turn settles cleanly',
            async () => {
              declinedAsk = (await loadThreads()).find(
                (entry) => entry.id === pendingDeclineAsk.id,
              );
              return (
                Boolean(declinedAsk) &&
                ['complete', 'failed', 'interrupted'].includes(declinedAsk.status)
              );
            },
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          await settled();
          await e2e.check('declined ask_user records a declined tool failure', () =>
            declinedAsk.messages.some(
              (entry) =>
                entry.tool?.name === 'ask_user' &&
                entry.tool.status === 'failed' &&
                /declined/iu.test(entry.content),
            ),
          );

          // Case B: Cancel unhappy path.
          await startNewChat();
          const knownBeforeCancel = new Set((await loadThreads()).map((entry) => entry.id));
          await type(s.message, askSingleQuestionPrompt);
          await tap(s.send);
          await e2e.waitFor(
            'ask_user presents Cancel on Clarification sheet',
            async () => (await query(s.clarificationCancel, true)).length > 0,
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingCancelAsk = (await loadThreads()).find(
            (entry) => !knownBeforeCancel.has(entry.id),
          );
          await tap(s.clarificationCancel);
          await e2e.waitFor(
            'Cancel dismisses the Clarification sheet',
            () => absent(s.clarificationSheet),
            { timeoutMs: 30_000 },
          );
          let cancelledAsk;
          await e2e.waitFor(
            'cancelled ask_user turn settles cleanly',
            async () => {
              cancelledAsk = (await loadThreads()).find(
                (entry) => entry.id === pendingCancelAsk.id,
              );
              return (
                Boolean(cancelledAsk) &&
                ['complete', 'failed', 'interrupted'].includes(cancelledAsk.status)
              );
            },
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          await settled();
          await e2e.check('cancelled ask_user records a cancelled tool failure', () =>
            cancelledAsk.messages.some(
              (entry) =>
                entry.tool?.name === 'ask_user' &&
                entry.tool.status === 'failed' &&
                /cancelled/iu.test(entry.content),
            ),
          );

          // Case C: Timing/race — Stop pressed while ask_user Clarification sheet is pending.
          await startNewChat();
          const knownBeforeAskStop = new Set((await loadThreads()).map((entry) => entry.id));
          await type(s.message, askSingleQuestionPrompt);
          await tap(s.send);
          await e2e.waitFor(
            'ask_user presents Stop on pending Clarification sheet',
            async () => (await query(s.clarificationStop, true)).length > 0,
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingStopAsk = (await loadThreads()).find(
            (entry) => !knownBeforeAskStop.has(entry.id),
          );
          await tap(s.clarificationStop);
          await e2e.waitFor(
            'Stop dismisses the pending Clarification sheet',
            () => absent(s.clarificationSheet),
            { timeoutMs: 30_000 },
          );
          let stoppedAsk;
          await e2e.waitFor(
            'Stop during ask_user interrupts the turn durably',
            async () => {
              stoppedAsk = (await loadThreads()).find((entry) => entry.id === pendingStopAsk.id);
              return stoppedAsk?.status === 'interrupted' && stoppedAsk.activeTurnId === null;
            },
            { timeoutMs: 60_000, intervalMs: 500 },
          );
          await settled();

          // Case D: Happy path — answer choice + free-text questions and submit.
          await startNewChat();
          const knownBeforeSubmit = new Set((await loadThreads()).map((entry) => entry.id));
          await type(s.message, askTwoQuestionsPrompt);
          await tap(s.send);
          await e2e.waitFor(
            'ask_user opens Clarification sheet for choice and free-text submission',
            async () =>
              (await query(s.clarificationOption('Staging'), true)).length > 0 &&
              (await query(s.clarificationSubmit, true)).length > 0,
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          const pendingSubmitAsk = (await loadThreads()).find(
            (entry) => !knownBeforeSubmit.has(entry.id),
          );
          await tap(s.clarificationOption('Staging'));
          await type(s.clarificationInput('Release note'), 'SHIP_READY_42');
          await hideKeyboard();
          await tap(s.clarificationSubmit);
          await e2e.waitFor(
            'submitting answers dismisses the Clarification sheet',
            () => absent(s.clarificationSheet),
            { timeoutMs: 30_000 },
          );
          let answeredAsk;
          await e2e.waitFor(
            'submitted ask_user turn completes cleanly',
            async () => {
              answeredAsk = (await loadThreads()).find((entry) => entry.id === pendingSubmitAsk.id);
              return (
                Boolean(answeredAsk) &&
                ['complete', 'failed', 'interrupted'].includes(answeredAsk.status)
              );
            },
            { timeoutMs: 300_000, intervalMs: 1_000 },
          );
          await e2e.expectEqual('answered ask_user turn completes', answeredAsk.status, 'complete');
          await settled();
          await e2e.check(
            'answered ask_user stores exact submitted choice and free-text answers',
            () => {
              const toolMessage = answeredAsk.messages.find(
                (entry) => entry.tool?.name === 'ask_user' && entry.tool.status === 'completed',
              );
              if (!toolMessage) {
                return false;
              }
              const parsed = JSON.parse(toolMessage.content);
              return (
                parsed.answers?.target === 'staging' && parsed.answers?.note === 'SHIP_READY_42'
              );
            },
          );

          // Persistent tasks (`todo_write` / `todo_read`) -> Execution card -> cold relaunch.
          await startNewChat();
          const statusBeforeTasks = (await runGit(['status', '--porcelain'])).stdout;
          const { chat: tasksChat, addedMessages: taskMessages } = await sendAndWait(
            'Use todo_write to save two tasks: id "audit" content "Audit seed fixture" status "completed", and id "verify" content "Verify release checklist" status "in_progress". Then call todo_read to confirm them. Do not modify any workspace files.',
          );
          await e2e.check('todo_write and todo_read both completed', () =>
            ['todo_write', 'todo_read'].every((toolName) =>
              taskMessages.some(
                (entry) => entry.tool?.name === toolName && entry.tool.status === 'completed',
              ),
            ),
          );
          await e2e.check(
            'durable thread document stores both tasks',
            () =>
              Array.isArray(tasksChat.tasks) &&
              tasksChat.tasks.some((task) => task.id === 'audit' && task.status === 'completed') &&
              tasksChat.tasks.some((task) => task.id === 'verify' && task.status === 'in_progress'),
          );
          await e2e.expectEqual(
            'todo_write and todo_read never modify workspace files',
            (await runGit(['status', '--porcelain'])).stdout,
            statusBeforeTasks,
          );
          await find(s.executionCardHeader, true);
          if (!(await source()).includes('1/2 done')) {
            await tap(s.executionCardHeader);
          }
          await e2e.waitFor(
            'Execution card expands to show task progress',
            async () => (await source()).includes('1/2 done'),
            { timeoutMs: 15_000 },
          );
          await capture('capabilities-execution-card');

          // Cold relaunch: durable tasks and Execution card survive without replaying turns.
          const preRelaunchTasks = structuredClone(tasksChat.tasks);
          const preRelaunchMessageCount = tasksChat.messages.length;
          await relaunch();
          await openChat(tasksChat.id);
          await find(s.executionCardHeader, true);
          const restoredTasksChat = (await loadThreads()).find(
            (entry) => entry.id === tasksChat.id,
          );
          await e2e.expectEqual(
            'durable tasks survive cold relaunch identically',
            restoredTasksChat?.tasks,
            preRelaunchTasks,
          );
          await e2e.expectEqual(
            'cold relaunch does not replay completed task turns',
            restoredTasksChat?.messages.length,
            preRelaunchMessageCount,
          );
        });

        await e2e.phase('capabilities-delegation', async () => {
          // Happy path: `task` explore child -> sub-agent card -> read-only SubAgentDetailView.
          await startNewChat();
          const { addedMessages } = await sendAndWait(
            'Call the task tool with one explore task whose prompt is: "Use read_file to read seed.txt and report its exact contents." Wait for the child result and summarize it. Do not call read_file yourself.',
          );
          await e2e.check('task delegation completed an explore child reading seed.txt', () =>
            addedMessages.some(
              (entry) =>
                entry.tool?.name === 'task' &&
                entry.tool.status === 'completed' &&
                Array.isArray(entry.children) &&
                entry.children.some(
                  (child) =>
                    child.agent === 'explore' &&
                    child.status === 'complete' &&
                    child.messages.some(
                      (message) =>
                        message.tool?.name === 'read_file' && message.tool.status === 'completed',
                    ),
                ),
            ),
          );
          await reveal(s.subAgentOpen);
          await tap(s.subAgentOpen);
          await find(s.subAgentBack, true);
          await e2e.check('SubAgentDetailView renders child transcript as read-only', async () => {
            const xml = await source();
            return (
              xml.includes('Sub-agent') &&
              (await query(s.message, true)).length === 0 &&
              (await query(s.send, true)).length === 0
            );
          });
          await capture('capabilities-subagent-detail');
          await tap(s.subAgentBack);
          await find(s.message, true);
          await settled();

          // Timing/race: Stop pressed while a delegated child is running settles cleanly.
          await startNewChat();
          const knownBeforeTaskStop = new Set((await loadThreads()).map((entry) => entry.id));
          await type(
            s.message,
            'Call the task tool with one explore task whose prompt is: "Read every file in the workspace and write a very long 4000-word exhaustive report."',
          );
          await tap(s.send);
          let runningTask;
          await e2e.waitFor(
            'delegated child enters running state with Stop available',
            async () => {
              runningTask = (await loadThreads()).find(
                (entry) => !knownBeforeTaskStop.has(entry.id),
              );
              const childRunning = runningTask?.messages.some(
                (entry) =>
                  entry.tool?.name === 'task' &&
                  Array.isArray(entry.children) &&
                  entry.children.some((child) => child.status === 'running'),
              );
              return (
                runningTask?.status === 'running' &&
                Boolean(childRunning) &&
                (await query(s.stop, true)).length > 0
              );
            },
            { timeoutMs: 180_000, intervalMs: 500 },
          );
          await tap(s.stop);
          let stoppedTask;
          await e2e.waitFor(
            'stopping a running delegated task settles durably as interrupted',
            async () => {
              stoppedTask = (await loadThreads()).find((entry) => entry.id === runningTask.id);
              return stoppedTask?.status === 'interrupted' && stoppedTask.activeTurnId === null;
            },
            { timeoutMs: 90_000, intervalMs: 500 },
          );
          await e2e.check('stopped delegated child settles as interrupted', () =>
            stoppedTask.messages.some(
              (entry) =>
                entry.tool?.name === 'task' &&
                Array.isArray(entry.children) &&
                entry.children.length > 0 &&
                entry.children.every((child) => child.status === 'interrupted'),
            ),
          );
          await settled();
          const recoveryTurn = await sendAndWait(
            'Use read_file to read seed.txt and confirm recovery. Do not edit files.',
            { threadId: stoppedTask.id },
          );
          await e2e.check('follow-up turn succeeds after stopping a delegated task', () =>
            recoveryTurn.addedMessages.some(
              (entry) => entry.tool?.name === 'read_file' && entry.tool.status === 'completed',
            ),
          );
        });

        await e2e.phase('capabilities-patch-and-code-intel', async () => {
          await put('src/math.ts', UNFORMATTED_MATH_TS);
          await put('src/main.ts', UNFORMATTED_MAIN_TS);

          // Unhappy path: invalid hunk in apply_patch fails atomically without touching disk.
          await startNewChat();
          const failedPatchTurn = await sendAndWait(
            'Read src/math.ts with read_file, then call apply_patch with an Update File patch for src/math.ts that tries to replace the nonexistent line "export const NEVER_EXISTS = 999;" with "export const NEVER_EXISTS = 1000;". Expect apply_patch to fail, do not retry, and report the error.',
          );
          await e2e.check('invalid apply_patch hunk records failure without corrupting files', () =>
            failedPatchTurn.addedMessages.some(
              (entry) => entry.tool?.name === 'apply_patch' && entry.tool.status === 'failed',
            ),
          );
          await e2e.expectEqual(
            'failed apply_patch leaves src/math.ts completely intact',
            await read('src/math.ts'),
            UNFORMATTED_MATH_TS,
          );
          await e2e.expectEqual(
            'failed apply_patch leaves src/main.ts completely intact',
            await read('src/main.ts'),
            UNFORMATTED_MAIN_TS,
          );

          // Happy path: coordinated multi-file apply_patch + automatic Prettier formatting +
          // TypeScript code_diagnostics.
          await startNewChat();
          const patchTurn = await sendAndWait(
            'Read src/math.ts and src/main.ts with read_file. Then call apply_patch once to update both files together: update add in src/math.ts to take three numbers (a:number,b:number,c:number):number{return a+b+c} and update src/main.ts to call add(2,3,4). After apply_patch completes, run code_diagnostics on src/main.ts and src/math.ts and report the results.',
          );
          await e2e.check('coordinated apply_patch and code_diagnostics both completed', () =>
            ['apply_patch', 'code_diagnostics'].every((toolName) =>
              patchTurn.addedMessages.some(
                (entry) => entry.tool?.name === toolName && entry.tool.status === 'completed',
              ),
            ),
          );
          const patchedMath = await read('src/math.ts');
          const patchedMain = await read('src/main.ts');
          await e2e.check(
            'src/math.ts was patched and automatically formatted by Prettier',
            () =>
              patchedMath.includes('a: number, b: number, c: number') &&
              patchedMath.includes('return a + b + c;') &&
              !patchedMath.includes('a:number') &&
              patchedMath.endsWith('\n'),
          );
          await e2e.check(
            'src/main.ts was patched and automatically formatted by Prettier',
            () =>
              patchedMain.includes('import { add } from "./math.ts";') &&
              patchedMain.includes('add(2, 3, 4);') &&
              !patchedMain.includes('add(2,3,4)') &&
              patchedMain.endsWith('\n'),
          );
          await e2e.check('apply_patch metadata reports successful Prettier formatting', () => {
            const patchResult = patchTurn.addedMessages.find(
              (entry) => entry.tool?.name === 'apply_patch' && entry.tool.status === 'completed',
            );
            if (!patchResult) {
              return false;
            }
            const parsed = JSON.parse(patchResult.content);
            return (
              Array.isArray(parsed.files) &&
              parsed.files.every(
                (file) =>
                  file.formatting?.status === 'formatted' ||
                  file.formatting?.status === 'unchanged',
              )
            );
          });
          await e2e.check(
            'code_diagnostics reports zero errors after the coordinated patch',
            () => {
              const diagnostics = patchTurn.addedMessages.filter(
                (entry) =>
                  entry.tool?.name === 'code_diagnostics' && entry.tool.status === 'completed',
              );
              return (
                diagnostics.length > 0 &&
                diagnostics.every((entry) => {
                  const parsed = JSON.parse(entry.content);
                  return Array.isArray(parsed.results) && parsed.results.length === 0;
                })
              );
            },
          );
          await capture('capabilities-patch-and-code-intel');
        });

        await e2e.phase('capabilities-artifacts-and-memory', async () => {
          const largeLog = buildLargeLogFixture();
          await e2e.check(
            'large-log.txt exceeds the 6 KiB offload fixture size',
            () => Buffer.byteLength(largeLog, 'utf8') > 6 * 1024,
          );
          await put('large-log.txt', largeLog);

          await startNewChat();
          const { chat: artifactChat, addedMessages } = await sendAndWait(
            'Call read_file on large-log.txt with offset 0 and limit 12000. Because the result is large, it will offload to an artifactId. Use search_tool_output with query "SENTINEL_ARTIFACT_TOKEN" (or read_tool_output) on that artifactId to read the exact sentinel token near the end, and reply with that exact token.',
          );
          const offloadedRead = addedMessages.find((entry) => {
            if (entry.tool?.name !== 'read_file' || entry.tool.status !== 'completed') {
              return false;
            }
            const parsed = JSON.parse(entry.content);
            return parsed.offloaded === true && typeof parsed.artifactId === 'string';
          });
          await e2e.check('large read_file offloaded to a durable artifactId', () =>
            Boolean(offloadedRead),
          );
          const { artifactId } = JSON.parse(offloadedRead.content);
          await e2e.check(
            'model retrieved the sentinel through read_tool_output or search_tool_output',
            () =>
              addedMessages.some(
                (entry) =>
                  (entry.tool?.name === 'search_tool_output' ||
                    entry.tool?.name === 'read_tool_output') &&
                  entry.tool.status === 'completed' &&
                  entry.content.includes(artifactId) &&
                  entry.content.includes(ARTIFACT_SENTINEL),
              ),
          );
          await e2e.check('final assistant reply includes the retrieved sentinel token', () =>
            addedMessages.some(
              (entry) => entry.role === 'assistant' && entry.content.includes(ARTIFACT_SENTINEL),
            ),
          );

          const artifactFiles = (await runtimeFiles('toolartifact-')).filter(
            (entry) => entry.includes(artifactChat.id) && entry.includes(artifactId),
          );
          await e2e.expectEqual(
            'exactly one native toolartifact-* runtime document exists for the offloaded read',
            artifactFiles.length,
            1,
          );
          const storedArtifact = await readJSON(path.join(runtimeRoot(), artifactFiles[0]));
          await e2e.check('native toolartifact-* runtime document stores the full sentinel', () =>
            storedArtifact.content.includes(ARTIFACT_SENTINEL),
          );

          // Cold relaunch: toolartifact-* document and settled history survive without replaying.
          const preRelaunchMessages = artifactChat.messages.length;
          await relaunch();
          await openChat(artifactChat.id);
          await find(s.message, true);
          const survivingArtifacts = (await runtimeFiles('toolartifact-')).filter(
            (entry) => entry.includes(artifactChat.id) && entry.includes(artifactId),
          );
          await e2e.expectEqual(
            'toolartifact-* runtime document survives cold relaunch',
            survivingArtifacts,
            artifactFiles,
          );
          const restoredArtifactChat = (await loadThreads()).find(
            (entry) => entry.id === artifactChat.id,
          );
          await e2e.expectEqual(
            'cold relaunch preserves settled artifact turn history without replaying work',
            restoredArtifactChat?.messages.length,
            preRelaunchMessages,
          );
          await e2e.expectEqual(
            'restored artifact conversation remains complete',
            restoredArtifactChat?.status,
            'complete',
          );
          await capture('capabilities-artifacts-and-memory');
        });
      } finally {
        if (catalogServer) {
          await catalogServer.stop();
        }
      }
    },
  });
}
