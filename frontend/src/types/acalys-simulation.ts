/**
 * Simulation suites — a named set of simulations run against assistants or
 * squads. Each simulation pairs a scenario (what the AI tester is trying to do)
 * with a personality (how it behaves), then declares what counts as success.
 */

export type SuiteMemberKind = "assistant" | "squad";

export type SuiteMember = {
  id: string;
  name: string;
  kind: SuiteMemberKind;
};

/** Who speaks first in the simulated call. */
export type StartsFirst = "AI tester" | "Assistant or squad";

export type SimulationPersonality = {
  /** Catalogue name, e.g. `Skeptical Sam (Default)`. */
  name: string;
  behavior: string;
  startsFirst: StartsFirst;
  /** Advanced settings — all optional overrides of the assistant's own stack. */
  modelProvider: string;
  model: string;
  transcriberProvider: string;
  transcriberLanguage: string;
  transcriberModel: string;
  voiceProvider: string;
  voiceId: string;
};

export type SuccessCriterion = {
  id: string;
  /** Structured-output name the run is checked against. */
  output: string;
  expected: string;
};

export type SimulationVariable = {
  id: string;
  name: string;
  value: string;
};

export type ToolMock = {
  id: string;
  /** Tool being mocked, e.g. `Check availability`. */
  tool: string;
  result: string;
  enabled: boolean;
};

export type Simulation = {
  id: string;
  scenarioName: string;
  intent: string;
  personality: SimulationPersonality;
  successCriteria: SuccessCriterion[];
  variables: SimulationVariable[];
  toolMocks: ToolMock[];
  webhookOnStart: boolean;
  webhookOnEnd: boolean;
};

export type SimulationSuite = {
  id: string;
  name: string;
  members: SuiteMember[];
  simulations: Simulation[];
  createdAt: string;
  updatedAt: string;
};

export type SimulationRunStatus = "Running" | "Passed" | "Failed";

export type SimulationRunItem = {
  simulationId: string;
  scenarioName: string;
  personalityName: string;
  targetName: string;
  status: SimulationRunStatus;
  note: string;
};

export type SimulationRun = {
  id: string;
  suiteId: string;
  suiteName: string;
  /** Assistants and squads the suite ran against, joined for the table. */
  targets: string;
  status: SimulationRunStatus;
  startedAt: string;
  durationMs: number;
  items: SimulationRunItem[];
};

/** A simulation is only runnable once it says what it is testing. */
export function isSimulationComplete(simulation: Simulation): boolean {
  return simulation.scenarioName.trim() !== "" && simulation.intent.trim() !== "";
}
