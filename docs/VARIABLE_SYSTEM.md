# Squad variable system

The runtime has one `RuntimeVariableBag` per Call. Assistants, Squad members, handoffs and reusable HTTP tools receive the same instance. Saved prompt/configuration text remains canonical Liquid; runtime values are never written back into an Assistant or Squad.

## Producers and precedence

Later accepted writes replace earlier values at the same path and append provenance. Protected server roots (`call`, `assistant`, `customer`, `phoneNumber`, `transport`) accept only SYSTEM writes; dynamic UTC clock roots cannot be overwritten.

| Order | Producer | Trust | Notes |
|---:|---|---|---|
| 1 | SYSTEM built-ins | server | Real Call, customer, phone-number, transport and active-Assistant data |
| 2 | Squad declared variables | operator | Saved Squad `variables` |
| 3 | Member `assistantOverrides.variableValues` | operator | Applied before the global Squad override |
| 4 | Squad `membersOverrides`/global override values | operator | Intentionally wins over member values |
| 5 | Call `assistantOverrides.variableValues` | operator | Call/test/simulation input, scoped to this Call |
| 6 | Tool extraction | external | Deterministic JSON response paths and aliases; ordered by fenced tool-call operation ID |
| 7 | Handoff function arguments | model | `destination` is removed because it is routing control, not a variable |
| 8 | Handoff schema extraction | model | Validated plain object; same-name values intentionally overwrite older values |
| 9 | Handoff aliases | operator expression over model data | Evaluated after extraction so aliases can depend on it |
| 10 | Destination Squad then Assistant override values | operator | Static values; Liquid strings inside `variableValues` remain literal |

Every retryable producer supplies an operation ID. A duplicate operation is ignored, and stale handoff extraction results cannot commit after the handoff generation or session state changes. An override layer's operation identity is its position in the layer list, not its source: rows 2 and 4 are both `SQUAD_OVERRIDE`, and a source-keyed identity would discard the later, higher-precedence layer as a replay and silently reverse the member/global order. The same applies to the destination layers in row 10, where each source appears twice.

## Built-ins and Liquid

The authenticated dashboard reads the built-in catalog from `GET /dashboard/v1/variables/catalog`. It includes UTC `now`, `currentDateTime`, `date`, `time`, `year`, `month`, `day`, plus supported `customer.*`, `phoneNumber.*`, `call.*`, `assistant.*`, and `transport.*` paths. The frontend list is an offline fallback shown only until that fetch resolves, and a repository test asserts its paths match the runtime catalogue exactly so the two cannot drift.

All runtime rendering uses bounded LiquidJS with own-property access, strict filters, UTC defaults, parse/output limits and failure isolation. It supports filters, conditions, loops, nested objects and array indexing. Missing output variables remain literal so a future call input is not silently erased; missing values in conditions retain Liquid falsey behavior. Template errors return the unmodified template rather than dropping a live Call.

System prompts, first messages, handoff messages/conditions, aliases and server-injected tool static body values use the shared engine and bag. A full-placeholder static tool value preserves its JSON type; static fields are applied after model arguments so the model cannot override them.

## Handoffs and extraction

`destination.variableExtractionPlan` is converted into a bounded JSON schema and executed as a dedicated structured extraction step before the destination's first turn. Only schema-valid object output is merged. Timeout, provider error, malformed output, null, arrays and type mismatch emit a low-cardinality failure event and the handoff continues with the previous bag intact.

Handoff function `parameters` are independently advertised to the model. Non-routing arguments enter the bag before extraction. Aliases follow extraction and can compose several extracted values. The downstream member renders its first message and system prompt only after these stages.

## Editor, test calls and simulations

`VariableTemplateEditor` always stores raw Liquid text. Known output expressions are highlighted separately from syntactically valid unresolved expressions. `{{` opens caret-adjacent, filterable autocomplete with pointer and Arrow/Enter/Tab/Escape behavior; metadata drives the compact hover title and accessible reference summary. Squad suggestions combine the backend catalog with reachable Squad variables, extraction fields and aliases.

Assistant and Squad test-call dialogs discover deduplicated external references, exclude built-ins and statically produced values, and send entered values through the actual Call API as `assistantOverrides.variableValues`. Squad Talk targets `squadId`, then admits and joins the real LiveKit web runtime. Simulation name/value pairs remain isolated test inputs; the frontend Liquid simulation evaluator uses the same Liquid syntax and never mutates saved configuration.

## Artifacts, privacy and security

At normal completion the final non-clock bag is written to `Call.artifact.variableValues`; internal provenance is stored separately for controlled debugging and is not returned by the ordinary Call presenter. Customer-visible operational logs record only event type, counts and normalized error codes—not variable names, values, prompts, tool arguments, headers or response bodies.

Zero Data Retention is sticky for the Call: if any active admitted member enables privacy mode, runtime values remain available in memory but neither final variable values nor provenance are persisted. Protected namespaces and server-side static tool fields are the security boundary; model arguments and model/external extraction are never treated as verified identity or authorization data.

## Compatibility matrix

| Vapi behavior | Status | Coverage |
|---|---|---|
| Canonical Liquid text, filters, conditions, arrays and nested paths | Implemented | Runtime template unit tests |
| Built-ins from authoritative call data and UTC clock | Implemented | Catalog/bag/session tests |
| Member override then global member override | Implemented | Squad API tests plus entry/destination layer-precedence tests |
| Shared bag across members and tools | Implemented | Greeter → Scheduler acceptance test |
| Handoff arguments, schema extraction, overwrite and aliases | Implemented | Handoff/session/extraction tests |
| Extraction failure does not abort transfer | Implemented | Failure-path tests |
| Destination static `variableValues` preserve Liquid literally | Implemented | Runtime and API round-trip tests |
| Tool response extraction and secure static parameters | Implemented for reusable HTTP/function execution | Tool runtime tests |
| Assistant and Squad web test-call variable input | Implemented | Frontend behavior and runtime admission tests |
| Final artifact values and ZDR suppression | Implemented | Runtime/artifact tests |
| Dashboard autocomplete/decoration interaction details | Implemented to observable documented semantics | Frontend behavior tests; exact current Vapi pixels were not independently verifiable |

