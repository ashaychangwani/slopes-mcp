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
| `slopes_get_activity` | Read ski-day stats, time breakdowns, best runs, notes, conditions, Rode With tags, and named run and lift segments. Set `includeCoordinates` for peak-speed locations and segment bounds. |
| `slopes_get_activity_profile` | Read timestamped Replay GPS, raw GPS, experimental GPS, or synced heart rate for a day or a `segmentIndex`. GPS samples include heading and accuracy. Coordinates are optional. |
| `slopes_get_activity_photo` | Read an attached activity image when a supported photo is synced. |
| `slopes_summarize_activities` | Calculate personal bests, time breakdowns, ski days, runs, distance, vertical, and resort visits across a date range or over your lifetime. |
| `slopes_get_account` | Read your profile, pass tier, resort preferences, and integration settings. |
| `slopes_list_friends`, `slopes_get_friend_stats` | Read the friend roster, resort visits, activity and trip comparisons, and month, season, or calendar-year leaderboards. |
| `slopes_list_trips`, `slopes_get_trip` | Read synced trips, destinations, participants, and linked recordings. |
| `slopes_get_library` | List synced Guide places, routes, areas, or collections. Read an individual item's metadata and geometry by ID. |
| `slopes_search_resorts`, `slopes_get_resort` | Search or browse resorts, trail maps, lifts and gates, live status, weather, surface conditions, and snowpack. |
| `slopes_list_inbox`, `slopes_get_event` | Read notifications, synced events, and available event details and standings. |

Dates use the recording's time zone offset when available and UTC otherwise. Distances and elevations are in meters, speeds in meters per second, and durations in seconds. The first list or summary downloads each synced recording's details. Later calls fetch changes and reuse recording details in memory.

Segment names with `nameSource: slopes_track_id` come from the ID in the recording. Names with `nameSource: gps_trail_match` are estimates based on the synced Replay GPS track and the resort's mapped trails. A segment can cover several trails, and close or unmapped trails can leave its name empty. `outsideRecordedSegmentsSeconds` includes gaps between segments. It is calculated from the recording's time range and segment timestamps.

GPS and heart-rate profiles sample evenly across the selection by default. Set `offset` to `0` and follow `nextOffset` for full-resolution pages. Set `source` to `raw`, `experimental`, or `heartRate` to select another synced file. A file's availability depends on what Slopes synced to the account. Phone-local health data may be visible in the app without a synced heart-rate file.

For northern season leaderboards, pass the starting calendar year. For example, `year: 2026` and `hemisphere: "north"` select the 2026–27 season. Live resort status uses the resort map's generation to match status entries to lift and trail names. Weather, live status, and snowpack coverage vary by resort.

This integration uses Slopes' own read endpoints and synced activity files. Slopes can change these endpoints. The login command supports Slopes email and password accounts. Recordings must be synced to the same account with Slopes Cloud Backup. [Slopes account documentation](https://slopes.helpscoutdocs.com/article/224-how-do-i-create-a-slopes-account-android)

## Tests

Run `npm test` to exercise sign-in handling, Logbook sync, trail matching, profile pagination, leaderboards, and resort status with simulated Slopes responses.
