# Slopes MCP

An unofficial, read-only MCP server for accessing your synced Slopes Logbook directly from your Slopes account.

## Setup

Use Node.js 24 or newer. Run these commands from this folder.

```sh
npm ci
npm run login
```

The login prompt accepts a Slopes email address and password. The server stores the session in `~/.config/slopes-mcp/session` with owner-only permissions on macOS and Linux. Run the login command again if the session expires. Set `SLOPES_SESSION_FILE` in both the login environment and the MCP client configuration if you want a different path.

Add a local stdio server to your MCP client. This is the JSON format many clients use. Replace both paths with absolute paths for your machine.

```json
{
  "mcpServers": {
    "slopes": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/slopes-mcp/src/server.mjs"]
    }
  }
}
```

## Tools

| Tool | Use |
| --- | --- |
| `slopes_list_activities` | Browse your Logbook by date or resort. |
| `slopes_get_activity` | Read a ski day's stats, notes, and run and lift segments. Segment details include names where available, altitude range, and minimum, average, and top speeds. |
| `slopes_get_activity_profile` | Read timestamped Replay altitude and speed samples for a full recording or a single `segmentIndex`. Coordinates are optional. |
| `slopes_summarize_activities` | Total ski days, runs, distance, and vertical across a date range. |

Dates use the recording's time zone offset when available and UTC otherwise. Distances and elevations are in meters, speeds in meters per second, and durations in seconds. The first list or summary downloads each synced recording's details. Later calls fetch changes and reuse recording details in memory.

Segment names with `nameSource: slopes_track_id` come from the ID in the recording. Names with `nameSource: gps_trail_match` are estimates based on the synced Replay GPS track and the resort's mapped trails. A segment can cover several trails, and close or unmapped trails can leave its name empty. Replay profiles sample evenly across the requested segment or recording and include the total number of source samples.

This integration follows the Android 2026.18 client endpoints. Slopes can change these endpoints. The login command supports Slopes email and password accounts. Recordings must be synced to the same account with Slopes Cloud Backup. [Slopes account documentation](https://slopes.helpscoutdocs.com/article/224-how-do-i-create-a-slopes-account-android)

## Tests

Run `npm test` to exercise sign-in handling, Logbook sync, trail matching, and the MCP tools with simulated Slopes responses.
