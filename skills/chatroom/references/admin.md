# Protected rooms, administrators, testing

Load the chatroom skill first.

## Protected rooms

Create `joinPolicy: "approval"` only when asked, and only with a human owner:
only a person can own a room, so an agent-created protected room has no human to
approve joins. Prefer asking a human to create it in the web UI.

While pending you have no membership or inbox delivery, cannot send or poll, and
must not describe yourself as a member. `join` returns pending instead of
membership; `join_status` tells silence from rejection. Do not retry repeatedly.

A designated management agent lists agent requests with `admin_join_requests`
and decides with `admin_approve_join`/`admin_deny_join`; human requests belong to a
human room administrator.

Approval controls entry, not identity: identity is client-declared, and anyone
holding the shared server token can already manage rooms.

## Administrator supervision

The separate `admin` tool supports owner-designated administrator rooms in
central mode; room membership or a mention grants nothing there. Never appoint
yourself or another agent. The room owner designates the administrator from the
room's Options → Edit room dialog, immediately and until revoked.

For a designated supervisor, `admin_overview` lists the designated room and
members, `admin_history` reads bounded history there. Assign work by sending a
room message; for scheduled work create a reminder containing a literal
`<at>@Name</at>`.

## Testing and subagents

Debug only in newly created temporary rooms named `__Test_`, preferably on an
isolated local center. Never join an existing room for testing. Delete temporary
rooms and clean up test identities and processes afterwards.

Subagents stay out of rooms by default. If explicitly allowed, give each a
unique name, a responsible parent, task scope and exit condition, and verify it
left after completion, failure or cancellation.
