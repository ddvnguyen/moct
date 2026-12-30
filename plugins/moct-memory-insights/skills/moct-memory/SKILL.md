---
name: moct-memory
description: Read MOCT team memory through the com.moct.memory-insights plugin's two read-only tools, memory_get and memory_inject.
---

# MOCT team memory

The `com.moct.memory-insights` plugin exposes two read-only MCP tools for MOCT
team memory. The workspace is fixed by the plugin credential; you cannot select
another workspace.

## `memory_get { ids: string[] }`

Fetch full memory records by id, 1 to 50 ids per call. Use it when you already
have record ids — for example from an index entry returned by `memory_inject` or
from an issue — and need the full title, body and metadata. Ids you cannot see,
that do not exist, or that were purged are returned in `missing` rather than as
a separate error. Calling `memory_get` counts as a citation of the records it
returns.

## `memory_inject { issue_id?: string }`

Return the memory block injected for the workspace. Pass `issue_id` (an issue
UUID) to narrow it to that issue: the current task's linked records and memory
load in the task layer ahead of wider layers. Use it at the start of work on an
issue to see the rules, conventions, decisions and notes that apply before
searching for specific ids. The result includes the loaded `entries` plus an
`index` of records that were omitted by the layer budget.

## Boundaries

Both tools read only. They never create, edit, approve, retract or purge memory.
If you need to change memory, report the proposed change instead of assuming a
tool can write it.
