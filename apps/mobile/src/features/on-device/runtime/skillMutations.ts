import { isRecord } from '@shared/records';
import { LocalModelInterrupted } from '../models/session';
import { isBuiltinSkill } from './builtinSkills';
import {
  parseSkillDefinition,
  PERSONAL_SKILL_BYTES,
  validSkillName,
  type LocalSkillPort,
  type LocalSkippedSkillFile,
} from './skillCatalog';
import type { LocalSkillAgent } from './skillConfig';
import type { LocalSkills } from './skills';
import {
  parsePersonalSkill,
  PERSONAL_PREFIX,
  PERSONAL_SKILL_DOCUMENT_BYTES,
  PERSONAL_SKILL_FILES,
  PERSONAL_SKILL_LIMIT,
  personalDocument,
  type StoredPersonalSkill,
} from './skillStore';
import { utf8Bytes } from './threadJournal';
import { argumentsRecord, LocalToolInputError, text } from './toolArguments';
import type { LocalToolPermission } from './toolDefinition';
import { safeWorkspacePath } from './workspaceGuidance';

export interface LocalPersonalSkillSave {
  name: string;
  resource: string;
  files: readonly string[];
  created: boolean;
}

export interface LocalPersonalSkillDelete {
  name: string;
  resource: string | null;
  deletedSkill: boolean;
  files: readonly string[];
}

export function assertEditablePersonalSkillName(
  name: unknown,
  action: 'edited' | 'deleted' | 'overwritten',
): asserts name is string {
  if (typeof name === 'string' && isBuiltinSkill(name)) {
    throw new LocalToolInputError(
      `"${name.trim().toLowerCase()}" is a built-in skill and cannot be ${action}.`,
    );
  }
  if (!validSkillName(name)) {
    throw new LocalToolInputError(
      'Personal skill names must be 1-64 lowercase letters/digits with single hyphens.',
    );
  }
}

function serializePersonalSkill(
  name: string,
  files: Record<string, string>,
  skipped: LocalSkippedSkillFile[],
): string {
  const entries = Object.entries(files);
  if (entries.length > PERSONAL_SKILL_FILES + 1) {
    throw new LocalToolInputError(
      `At most ${String(PERSONAL_SKILL_FILES)} bundled files can be saved in a personal skill.`,
    );
  }
  let bytes = 0;
  for (const [, content] of entries) {
    bytes += utf8Bytes(content);
    if (bytes > PERSONAL_SKILL_BYTES) {
      throw new LocalToolInputError('This personal skill exceeds the 4 MiB limit.');
    }
  }
  const raw = JSON.stringify({ version: 1, name, files, skipped });
  if (utf8Bytes(raw) > PERSONAL_SKILL_DOCUMENT_BYTES) {
    throw new LocalToolInputError('This skill is too large to save as a personal skill.');
  }
  return raw;
}

/**
 * Creates or updates a personal skill on this device without needing a workspace.
 * Built-in skills can never be edited or overwritten.
 */
export async function savePersonalSkill(
  native: LocalSkillPort,
  name: string,
  content: string,
  resource = 'SKILL.md',
  beforeWrite?: () => Promise<void> | void,
): Promise<LocalPersonalSkillSave> {
  assertEditablePersonalSkillName(name, 'edited');
  const path = safeWorkspacePath(resource);
  if (path === 'SKILL.md') {
    if (!content.trim()) {
      throw new LocalToolInputError('SKILL.md cannot be empty.');
    }
    parseSkillDefinition(content, name);
  }
  await beforeWrite?.();
  const document = personalDocument(name);
  const existing = await native.readRuntimeDocument(document);
  let stored: StoredPersonalSkill;
  if (existing === null) {
    if (path !== 'SKILL.md') {
      throw new LocalToolInputError(
        `Save SKILL.md for "${name}" before adding bundled file "${path}".`,
      );
    }
    const names = await native.listRuntimeDocuments(PERSONAL_PREFIX);
    if (!names.includes(document) && names.length >= PERSONAL_SKILL_LIMIT) {
      throw new LocalToolInputError(
        `At most ${String(PERSONAL_SKILL_LIMIT)} personal skills can be saved.`,
      );
    }
    stored = { files: {}, skipped: [] };
  } else {
    try {
      stored = parsePersonalSkill(existing, name);
    } catch (error) {
      if (path !== 'SKILL.md') {
        throw error;
      }
      stored = { files: {}, skipped: [] };
    }
  }
  const files = { ...stored.files, [path]: content };
  const skipped = stored.skipped.filter((entry) => entry.path !== path);
  const raw = serializePersonalSkill(name, files, skipped);
  await beforeWrite?.();
  await native.writeRuntimeDocument(document, raw);
  return {
    name,
    resource: path,
    files: Object.keys(files).sort(),
    created: existing === null,
  };
}

/**
 * Deletes a personal skill (or one of its bundled resource files) from this device.
 * Built-in skills can never be deleted.
 */
export async function deletePersonalSkill(
  native: LocalSkillPort,
  name: string,
  resource?: string,
  beforeWrite?: () => Promise<void> | void,
): Promise<LocalPersonalSkillDelete> {
  assertEditablePersonalSkillName(name, 'deleted');
  await beforeWrite?.();
  const document = personalDocument(name);
  const existing = await native.readRuntimeDocument(document);
  if (existing === null) {
    throw new LocalToolInputError(`No personal skill named "${name}" exists on this device.`);
  }
  if (resource === undefined) {
    await beforeWrite?.();
    await native.removeRuntimeDocument(document);
    return { name, resource: null, deletedSkill: true, files: [] };
  }
  const path = safeWorkspacePath(resource);
  if (path === 'SKILL.md') {
    throw new LocalToolInputError(
      'Omit resource to delete the entire personal skill instead of deleting SKILL.md alone.',
    );
  }
  const stored = parsePersonalSkill(existing, name);
  if (!Object.hasOwn(stored.files, path)) {
    throw new LocalToolInputError(`${path} is not a file in personal skill "${name}".`);
  }
  const files = Object.fromEntries(Object.entries(stored.files).filter(([key]) => key !== path));
  const raw = serializePersonalSkill(name, files, stored.skipped);
  await beforeWrite?.();
  await native.writeRuntimeDocument(document, raw);
  return { name, resource: path, deletedSkill: false, files: Object.keys(files).sort() };
}

export type SkillMutation =
  | { action: 'save'; name: string; content: string; resource: string }
  | { action: 'delete'; name: string; resource?: string };

export function parseSkillMutation(input: unknown): SkillMutation | null {
  if (!isRecord(input) || input['action'] === undefined) {
    return null;
  }
  const action = input['action'];
  if (action !== 'save' && action !== 'delete') {
    throw new LocalToolInputError('action must be "save" or "delete" (or omit action to read).');
  }
  if (action === 'save') {
    const args = argumentsRecord(input, ['action', 'name', 'content', 'resource']);
    const name = text(args, 'name', 64);
    assertEditablePersonalSkillName(name, 'edited');
    const content = text(args, 'content', PERSONAL_SKILL_BYTES, 0);
    const resource =
      args['resource'] === undefined ? 'SKILL.md' : safeWorkspacePath(text(args, 'resource', 1024));
    if (resource === 'SKILL.md') {
      if (!content.trim()) {
        throw new LocalToolInputError('SKILL.md cannot be empty.');
      }
      const parsed = parseSkillDefinition(content, name);
      if (parsed.allowedTools.length > 0) {
        throw new LocalToolInputError(
          'Agent-authored personal skills cannot grant allowed-tools. Edit the skill in Settings if you want pre-approved tools.',
        );
      }
    }
    return { action: 'save', name, content, resource };
  }
  const args = argumentsRecord(input, ['action', 'name', 'resource']);
  const name = text(args, 'name', 64);
  assertEditablePersonalSkillName(name, 'deleted');
  if (args['resource'] === undefined) {
    return { action: 'delete', name };
  }
  const resource = safeWorkspacePath(text(args, 'resource', 1024));
  if (resource === 'SKILL.md') {
    throw new LocalToolInputError(
      'Omit resource to delete the entire personal skill instead of deleting SKILL.md alone.',
    );
  }
  return { action: 'delete', name, resource };
}

export function skillMutationPermission(
  input: unknown,
  agent: LocalSkillAgent,
): LocalToolPermission | null {
  const mutation = parseSkillMutation(input);
  if (!mutation) {
    return null;
  }
  if (agent === 'explore') {
    throw new LocalToolInputError(
      'Not run: this child is read-only and cannot modify or delete skills.',
    );
  }
  if (mutation.action === 'save') {
    return {
      kind: 'edit',
      summary:
        mutation.resource === 'SKILL.md'
          ? `Save personal skill ${mutation.name}`
          : `Save ${mutation.resource} in personal skill ${mutation.name}`,
    };
  }
  return {
    kind: 'delete',
    summary: mutation.resource
      ? `Delete ${mutation.resource} from personal skill ${mutation.name}`
      : `Delete personal skill ${mutation.name}`,
  };
}

/** Creates, updates, or deletes a personal skill on this device. Built-in skills are immutable. */
export async function executeLocalSkillMutation(
  skills: LocalSkills,
  mutation: SkillMutation,
  context: { workspace: string | null; agent: LocalSkillAgent; signal?: AbortSignal },
): Promise<object> {
  if (context.agent === 'explore') {
    throw new LocalToolInputError(
      'Not run: this child is read-only and cannot modify or delete skills.',
    );
  }
  const verifyAllowed = async () => {
    if (context.signal?.aborted) {
      throw new LocalModelInterrupted();
    }
    const latest = await skills.catalog(context.workspace);
    if (context.signal?.aborted) {
      throw new LocalModelInterrupted();
    }
    if (!skills.toolEnabled(latest, context.agent)) {
      throw new LocalToolInputError('Skills are turned off for this agent.');
    }
  };
  await verifyAllowed();
  if (mutation.action === 'delete') {
    const deleted = await skills.deletePersonal(mutation.name, mutation.resource, verifyAllowed);
    return {
      name: deleted.name,
      resource: deleted.resource,
      deletedSkill: deleted.deletedSkill,
      fileCount: deleted.files.length,
    };
  }
  const saved = await skills.savePersonal(
    mutation.name,
    mutation.content,
    mutation.resource,
    verifyAllowed,
  );
  const refreshed = await skills.catalog(context.workspace);
  const active = refreshed.skills.find((entry) => entry.name === mutation.name);
  const note =
    active && active.sourceKind !== 'personal'
      ? `Saved as a personal skill, but ${active.location} currently shadows it in this workspace.`
      : undefined;
  return {
    name: saved.name,
    resource: saved.resource,
    source: 'personal',
    location: `personal/${saved.name}`,
    fileCount: saved.files.length,
    created: saved.created,
    ...(note ? { note } : {}),
  };
}
