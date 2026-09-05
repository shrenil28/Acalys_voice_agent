# C.4D upgrade rehearsal

"Fresh database green" says nothing about upgrading a database that already holds Calls. These
two scripts answer the second question, and they are kept because the next schema round will need
the same shape.

```bash
cd backend
ADMIN_URL="$(grep -oP '(?<=^DATABASE_URL=).*' .env)" node scripts/rehearsal/c4d-upgrade-rehearsal.mjs

set -a; . ./.env; set +a
export DATABASE_URL="$(echo "$DATABASE_URL" | sed 's|/[^/]*$|/acalys_upgrade_rehearsal|')"
npx tsx scripts/rehearsal/c4d-read-compatibility.mts
```

`c4d-upgrade-rehearsal.mjs` builds the schema as it stood immediately before `0049`, populates it
with the shapes the upgrade must survive -- historical Calls with their append-only transition
logs, admitted and reachable frozen Squad graphs, a completed boundary and a prepared one, and a
second organization for isolation -- then applies `0049` → `0051` the way the real runner does and
checks sixteen invariants.

`c4d-read-compatibility.mts` then reads that upgraded database through the application's OWN
Drizzle schema, which is a different question from whether the SQL applied: it proves the current
code can read rows the pre-C.4D schema wrote.

Seeding is deliberately done through the real invariants rather than around them. Getting a valid
Call in required a published assistant version whose label matches, a Squad whose entry assistant
is one of its members (a deferred check, so the pair is only valid together), and a Call that
walks to a terminal state rather than being created in one, because a non-terminal web Call must
own a dispatcher job. Every one of those is a constraint a careless fixture would have bypassed.
