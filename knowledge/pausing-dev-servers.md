# Pausing the background servers without losing their data

## Situation

The author asks to pause background tasks, or the computer is needed for something else, while `server/scripts/dev.sh` (or a stand made from it) is running.

## Essence

Stopping such a task deletes its database: the script's trap removes the temporary cluster, and with it every account, the one on the author's phone included. The "Stop" button in the app does the same.

## Solution

Freeze instead: `kill -STOP` to the script, the server, the PostgreSQL postmaster and its children (`pgrep -P PID`), `docker pause NAME` for containers; later `kill -CONT` and `docker unpause`. After a pause of six hours everything went on, accounts included. The app still lists the tasks as running, and the memory stays taken: say both. The Mac's LAN address may change meanwhile, and a stand bound to the old address is then out of reach.
