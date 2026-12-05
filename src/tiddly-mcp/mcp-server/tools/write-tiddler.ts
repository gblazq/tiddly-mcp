/**
 * Write tiddler tool - create or update a tiddler
 */

import { z } from 'zod';
import type { MCPTool, TiddlerFieldValue } from '../types';

/**
 * Fields the tool manages itself, which can't be set through `fields`
 */
const RESERVED_FIELDS = new Set(['title', 'text', 'tags', 'type', 'created', 'creator', 'modified', 'modifier']);

const writeTiddlerInputSchema = z.object({
  title: z.string().describe('Title of the tiddler'),
  text: z.string().describe('Content/text of the tiddler'),
  tags: z.array(z.string()).optional().describe(
    'Array of tags for the tiddler. Replaces the existing tags. Omit to keep the existing tags; pass an empty array to remove all tags.',
  ),
  type: z.string().optional().describe('Content type. Omit to keep the existing type (or use the default type for a new tiddler).'),
  fields: z.record(z.string(), z.string()).optional().describe(
    "Other fields to set, as name/value strings. Fields not listed are kept. Set a field to an empty string to remove it. Can't include title, text, tags, type, created, creator, modified or modifier.",
  ),
  expectedModified: z.string().optional().describe(
    "The tiddler's `modified` value from when you read it. If given, the write fails instead of overwriting a tiddler that has changed since then (or was deleted). Recommended when updating an existing tiddler.",
  ),
  username: z.string().default('tiddly-mcp').describe('Username of the agent creating or updating the tiddler. AI agents should use their name in lowercase.'),
});

const writeTiddlerOutputSchema = z.object({
  success: z.boolean().describe('Whether the write operation was successful'),
  message: z.string().describe('Human-readable message describing the result of the operation'),
  title: z.string().describe('Title of the tiddler that was created or updated'),
  operation: z.enum(['created', 'updated']).describe('Whether the tiddler was created or updated'),
  modified: z.string().optional().describe("The tiddler's new `modified` value, for use as expectedModified in a later write"),
}).describe('Result of the tiddler write operation');

/**
 * Convert a TiddlyWiki date field to milliseconds since the epoch.
 * Accepts Date objects, ISO 8601 strings and TiddlyWiki's YYYYMMDDHHmmssSSS UTC format.
 */
export function toTimestamp(value: TiddlerFieldValue): number | undefined {
  // Not `instanceof Date`: TiddlyWiki runs plugin modules in a separate
  // JavaScript context, so the wiki's Dates come from a different Date class.
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const time = (value as Date).getTime();
    return Number.isNaN(time) ? undefined : time;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const tiddlyWikiDate = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})?$/.exec(value.trim());
  if (tiddlyWikiDate) {
    const [, year, month, day, hour, minute, second, millisecond] = tiddlyWikiDate;
    return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number((millisecond as string | undefined) ?? '0'));
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function formatTimestamp(value: TiddlerFieldValue): string {
  const timestamp = toTimestamp(value);
  return timestamp === undefined ? 'unknown' : new Date(timestamp).toISOString();
}

export const writeTiddlerTool: MCPTool<typeof writeTiddlerInputSchema, typeof writeTiddlerOutputSchema> = {
  name: 'write_tiddler',
  description:
    "Create or update a tiddler. When updating, fields you don't pass (tags, type, other fields) are kept. To avoid overwriting changes made by someone else, pass the `modified` value from read_tiddler as expectedModified.",
  inputSchema: writeTiddlerInputSchema,
  outputSchema: writeTiddlerOutputSchema,
  // eslint-disable-next-line @typescript-eslint/require-await
  async handler(arguments_, wiki) {
    console.log(`[MCP] write_tiddler title=${arguments_.title}`);
    const existingTiddler = wiki.getTiddler(arguments_.title);
    const operation = existingTiddler ? 'updated' as const : 'created' as const;

    const errorResult = (message: string) => {
      const errorData = { success: false, message, title: arguments_.title, operation };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(errorData, null, 2) }],
        structuredContent: errorData,
        isError: true,
      };
    };

    try {
      // Reject fields the tool manages itself
      const reservedFields = Object.keys(arguments_.fields ?? {}).filter((name) => RESERVED_FIELDS.has(name));
      if (reservedFields.length > 0) {
        return errorResult(`Can't set ${reservedFields.join(', ')} through fields. Use the dedicated parameters instead.`);
      }

      // Refuse to overwrite a tiddler that changed since the caller read it.
      // The check and the write below run without yielding to the event loop,
      // so no other request can change the tiddler in between.
      if (arguments_.expectedModified !== undefined) {
        const expected = toTimestamp(arguments_.expectedModified);
        if (expected === undefined) {
          return errorResult(`expectedModified "${arguments_.expectedModified}" is not a valid date.`);
        }
        if (!existingTiddler) {
          return errorResult(`Conflict: tiddler "${arguments_.title}" no longer exists. It may have been deleted or renamed since you read it.`);
        }
        const current = toTimestamp(existingTiddler.fields.modified);
        if (current !== expected) {
          const modifier = typeof existingTiddler.fields.modifier === 'string' ? existingTiddler.fields.modifier : 'unknown';
          return errorResult(
            `Conflict: tiddler "${arguments_.title}" was modified at ${
              formatTimestamp(existingTiddler.fields.modified)
            } by ${modifier}, after the version you read. Read it again and reapply your changes.`,
          );
        }
      }

      const now = new Date();
      const defaultType = wiki.getTiddlerText('$:/plugins/rryan/tiddly-mcp/configs/default-content-type', 'text/vnd.tiddlywiki');

      // Start from the existing fields so anything not passed is kept
      const tiddlerFields: Record<string, TiddlerFieldValue> = existingTiddler
        ? { ...existingTiddler.fields }
        : { created: now, creator: arguments_.username, type: defaultType };

      for (const [name, value] of Object.entries(arguments_.fields ?? {})) {
        if (value === '') {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete tiddlerFields[name];
        } else {
          tiddlerFields[name] = value;
        }
      }

      tiddlerFields.title = arguments_.title;
      tiddlerFields.text = arguments_.text;
      tiddlerFields.modified = now;
      tiddlerFields.modifier = arguments_.username;
      if (arguments_.type !== undefined) {
        tiddlerFields.type = arguments_.type;
      }
      if (arguments_.tags !== undefined) {
        if (arguments_.tags.length > 0) {
          tiddlerFields.tags = arguments_.tags;
        } else {
          delete tiddlerFields.tags;
        }
      }

      // Create/update the tiddler
      wiki.addTiddler(tiddlerFields);

      const successData = {
        success: true,
        message: `Tiddler "${arguments_.title}" ${operation} successfully`,
        title: arguments_.title,
        operation,
        modified: now.toISOString(),
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(successData, null, 2),
          },
        ],
        structuredContent: successData,
      };
    } catch (error) {
      return errorResult(`Error writing tiddler: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
