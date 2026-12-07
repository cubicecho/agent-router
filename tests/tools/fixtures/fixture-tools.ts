/**
 * The fixture's tools, which `stdio-server.ts` serves over stdio and a test may serve over HTTP in its own process.
 * `crash` exits the process it runs in, so only the stdio child may be asked to.
 */
import { inputRequired, type McpServer, specTypeSchemas } from '@cubicecho/mcp-host';
import { z } from 'zod';

/** What `crash` writes to stderr on its way out. */
const CRASH_LINE = 'fixture crashed on purpose';

/** The question `ask` puts. */
const CODE_QUESTION = {
  message: 'What is the code?',
  requestedSchema: { type: 'object' as const, properties: { code: { type: 'string' as const } }, required: ['code'] },
};

/**
 * Answers with one text block.
 *
 * @param text - The text.
 * @returns The tool result.
 */
const text = (text: string) => ({ content: [{ type: 'text' as const, text }] });

/**
 * Registers the fixture's tools.
 *
 * @param server - The instance for this connection.
 * @param isModern - Whether it speaks 2026-07-28, which asks in-band rather than with `elicitation/create`.
 */
export function registerFixtureTools(server: McpServer, isModern: boolean): void {
  server.registerTool(
    'echo',
    { description: 'Answers with its text.', inputSchema: z.object({ text: z.string() }) },
    (args) => text(args.text),
  );
  server.registerTool('pid', { description: 'Reports its process id.' }, () => text(String(process.pid)));
  server.registerTool('env', { description: 'Reports its environment.' }, () => text(JSON.stringify(process.env)));
  server.registerTool('cwd', { description: 'Reports its folder.' }, () => text(process.cwd()));
  server.registerTool(
    'sleep',
    { description: 'Waits, then answers.', inputSchema: z.object({ ms: z.number() }) },
    async (args) => {
      await new Promise((resolve) => setTimeout(resolve, args.ms));
      return text('slept');
    },
  );
  server.registerTool('fail', { description: 'Reports a failure.' }, () => ({
    content: [{ type: 'text' as const, text: 'it went wrong' }],
    isError: true,
  }));
  server.registerTool('crash', { description: 'Exits without answering.' }, () => {
    process.stderr.write(`${CRASH_LINE}\n`, () => process.exit(1));
    return new Promise<never>(() => undefined);
  });
  server.registerTool(
    'ask',
    {
      description: 'Asks its caller for a code, and says what it got.',
      inputSchema: z.object({ quiet: z.boolean().optional() }),
    },
    async (args, ctx) => {
      let answer: unknown;
      if (isModern) {
        answer = ctx.mcpReq.inputResponses?.code;
        if (answer === undefined) {
          return inputRequired({ inputRequests: { code: inputRequired.elicit(CODE_QUESTION) } });
        }
      } else {
        answer = await ctx.mcpReq.elicitInput(CODE_QUESTION);
      }
      const checked = specTypeSchemas.ElicitResult['~standard'].validate(answer);
      const said = checked.issues === undefined ? checked.value : { action: 'cancel' as const };
      if (args.quiet === true) {
        return text(said.action);
      }
      return text(said.action === 'accept' ? `got ${String(said.content?.code)}` : said.action);
    },
  );
  server.registerTool('grow', { description: 'Adds the `extra` tool.' }, () => {
    server.registerTool('extra', { description: 'Added by `grow`.' }, () => text('extra'));
    return text('grown');
  });
}
