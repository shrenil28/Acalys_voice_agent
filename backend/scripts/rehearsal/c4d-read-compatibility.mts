/**
 * Can the CURRENT code read a database populated before C.4D and then upgraded?
 *
 * Schema compatibility and application compatibility are different questions. This asks the
 * second one through the application's OWN Drizzle schema -- the same table and column
 * definitions the running services use -- against rows written by the pre-C.4D schema.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { asc, eq } from "drizzle-orm";
import {
  calls, callHandoffBoundaries, callRuntimeSquadGraphs, callRuntimeArrivals,
} from "./src/common/db/schema.js";

const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
const db = drizzle(client);

const historical = await db.select().from(calls).orderBy(asc(calls.id));
console.log("calls readable:", historical.length, historical.map((c) => c.status).join(","));

const graphs = await db.select().from(callRuntimeSquadGraphs)
  .where(eq(callRuntimeSquadGraphs.callId, "call_old")).orderBy(asc(callRuntimeSquadGraphs.id));
console.log("frozen graphs readable:", graphs.length);
for (const g of graphs) {
  console.log(`  ${g.origin} squadId=${g.squadId ?? "null"} digest=${g.transientDigest ?? "null"} rev=${g.squadRevision ?? "null"} members=${(g.members as unknown[]).length}`);
}

const boundaries = await db.select().from(callHandoffBoundaries)
  .where(eq(callHandoffBoundaries.callId, "call_old")).orderBy(asc(callHandoffBoundaries.handoffNumber));
console.log("boundaries readable:", boundaries.length);
for (const b of boundaries) {
  console.log(`  #${b.handoffNumber} ${b.state} to=${b.toMemberName} arrival=${b.arrivalId ?? "null"}`);
}

const arrivals = await db.select().from(callRuntimeArrivals);
console.log("arrivals readable:", arrivals.length);

await client.end();
console.log("READ COMPATIBILITY GREEN");
