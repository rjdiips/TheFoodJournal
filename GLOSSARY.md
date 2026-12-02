# NutriParse

The language of the browser-facing nutrition app and the journal it reads and writes.

## Language

**Web app**:
The browser-facing NutriParse application served by the local backend. It consists of Compose and the Food Journal.
_Avoid_: CLI, front end, UI

**Compose**:
The prompt-first surface that turns meal text into editable nutrition rows or ingredient lists into recipes.
_Avoid_: Home, main page

**Estimate**:
The Compose intent that turns a meal description into one editable row per food.
_Avoid_: Parse, suggest

**Cook**:
The Compose intent that turns an ingredient list into three recipe ideas with per-serving macros.
_Avoid_: Recipe generator, leftovers

**Journal store**:
The single persisted document containing the calorie goal and every saved entry.
_Avoid_: Database, data file

**Journal**:
The read side of the journal store inside Compose, showing today's totals and history by day.
_Avoid_: Journal view, diary, history page

**Food Journal**:
The standalone browser page that reads and writes the same journal store as Compose.
_Avoid_: Second app, separate journal

**Account**:
A person authenticated by Firebase and identified by a verified UID. One account owns at most one account journal.
_Avoid_: User, profile

**Device journal**:
The anonymous journal this browser owns while signed out, keyed by its 32-hex id. It is the source a claim or combine consumes.
_Avoid_: Local journal, guest journal

**Account journal**:
The server-derived journal named `account:<uid>`, reached only through a verified Firebase token.
_Avoid_: Cloud journal, synced journal

**Claim**:
Adopting a device journal into an empty account journal, preserving its entries, entry ids, and calorie goal while marking the device journal consumed.
_Avoid_: Import, upload, merge

**Combine**:
Merging a device journal into a non-empty account journal, keeping every entry from both sides and the account's existing calorie goal, without deduplicating similar rows.
_Avoid_: Dedupe, overwrite

**Entry**:
One saved food row with a name, portion, calories, macros, meal, and date.
_Avoid_: Item, record
