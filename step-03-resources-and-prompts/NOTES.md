# Step 03 notes

## Why list-changed notifications are off

`listChanged` tells a client "I'll ping you when my list of resources or prompts changes."
To send that ping, the server needs an open connection to the client that stays alive
between requests.

My Worker doesn't have one. `createMcpHandler` builds a fresh `McpServer` for every request,
answers it, and throws it away. Nothing is left running to notice a change, and there is no
stream to push a notification down. So I set `listChanged: false` (for both resources and
prompts) rather than promise something the server can't do. Clients just call
`resources/list` again when they want the latest notes.

## Why a new note can take a while to show in `resources/list`

Notes live in Workers KV, and KV is eventually consistent. When I create a note, the write
is visible straight away in the data centre that handled it, but other locations keep a
cached copy of the data and only see the new key once that cache expires.

`resources/list` is built from `KV.list()`, which goes through that cache, and `list()` has
no option to skip it. So a note I just created can be missing from the list for a while
(Cloudflare's docs say up to 60 seconds or more). Reading the note directly by its URI
(`notes://note/{id}`) doesn't have this problem: a read by key sees the new note at once.

Locally with `wrangler dev` there's no delay, because the local KV is a single store.

## Tool, resource or prompt?

The rule I follow: **tools** are for the model to call, **resources** are data the app
attaches as context, **prompts** are templates the user picks.

| Feature | Type | Why |
|---|---|---|
| `list_notes` | Tool | The model decides when it needs to browse notes or look up an id. Also pages through every note, not just the newest 100. |
| `get_note` | Tool | The model fetches a note's full text when it needs it mid-conversation. |
| `create_note` | Tool | It changes data. Only tools should do things; resources are read-only. |
| `delete_note` | Tool | Also changes data, and it's destructive, so it's marked that way and the client can ask before running it. |
| `notes://note/{id}` | Resource | A note is just content. The app (or I) can pick notes and attach them as context, without the model having to call anything. |
| `summarize_notes` | Prompt | It's something I choose to run, like a slash command. It bundles an instruction plus the notes (embedded as resources) into a ready-made message, with an optional `tag` argument. It reads only, never changes anything. |
