// `workspaces` tool (M-1130): every workspace of the owner, whether writes have an
// agent identity there, and optionally a status summary for each.
import { listWorkspaces, withWorkspace, hasAgentToken } from "./workspaces.mjs";
import { statusSummary } from "./status.mjs";

export const WORKSPACE_TOOLS = [
  {
    def: {
      name: "workspaces",
      title: "Workspaces",
      description:
        "List every Multica workspace of the owner (id, slug, name, issue prefix) and whether writes have an agent identity there (write_identity: agent_token | none; with none, writes in that workspace fail, they never use the owner's token). With include_status, also a status_summary per workspace. Pass a slug as `workspace` to any status, write or thread tool, and to the Multica read tools, to target it; the default is the server's home workspace. Read only.",
      inputSchema: {
        type: "object",
        properties: {
          include_status: {
            type: "boolean",
            description: "Add a status summary for each workspace (default false).",
          },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async run(a) {
      const list = await listWorkspaces({ fresh: true });
      const home = process.env.MULTICA_WORKSPACE_ID || "";
      const out = await Promise.all(
        list.map(async (w) => {
          const row = {
            ...w,
            default: w.id === home,
            write_identity: hasAgentToken(w) ? "agent_token" : "none",
          };
          if (a.include_status === true) {
            try {
              row.status = await withWorkspace(w.id, () => statusSummary());
            } catch (err) {
              row.status_error = err.message;
            }
          }
          return row;
        }),
      );
      return { workspaces: out };
    },
  },
];
