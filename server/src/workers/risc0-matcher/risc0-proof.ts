import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { delimiter, join } from "node:path";
import { hashFields } from "@pnlx/crypto";
import type { ProofArtifact } from "@pnlx/proof-system";
import type { BatchSettlement, Hex, ProofMeta } from "@pnlx/protocol-types";
import { assertBatchSettlementCapacity, batchEntryFundingIndex, batchSettlementPublicInputHash } from "@/shared/protocol/batch-settlement-proof";
import { assertBatchExecutionBudget } from "@/shared/protocol/batch-budget";
import { FEE_CONFIG_HASH } from "@/shared/protocol/fee-config";
import { matchTranscriptDigest } from "@/workers/batch-matcher/match-transcript";
import { matchingPayloadCommitment } from "@/workers/batch-matcher/private-intent";
import type { SettlementProof, SettlementProofInput } from "@/workers/proof-coordinator/proof-coordinator.model";
import { consumeRunpodDiagnosticOnce, saveRunpodErrorTrace } from "./runpod-diagnostics";

export const RISC0_BATCH_MATCH_CIRCUIT_ID = "batch-match";
export const RISC0_GROTH16_SEAL_BYTES = 260;
export const RISC0_BATCH_MATCH_IMAGE_ID = batchMatchImageId();
export const RISC0_BATCH_MATCH_CIRCUIT_KEY = hashFields("circuit-key", [
  "risc0-batch-match-append-tree",
]);
export const RISC0_BATCH_MATCH_CIRCUIT_HASH = sourceHash("risc0/batch-match");
export const RISC0_STELLAR_VERIFIER_PARAMETERS_HASH = fileHash(
  "vendor/stellar-risc0-verifier/contracts/groth16-verifier/parameters.json",
);
export const RISC0_STELLAR_VERIFIER_HASH = risc0VerifierIdentity(
  RISC0_STELLAR_VERIFIER_PARAMETERS_HASH, RISC0_BATCH_MATCH_IMAGE_ID,
);

export function risc0VerifierIdentity(parametersHash:Hex,imageId:Hex):Hex {
  for(const value of [parametersHash,imageId]) {
    if(!/^0x[0-9a-f]{64}$/i.test(value)||BigInt(value)===0n)throw new Error("invalid RISC0 verifier identity input");
  }
  return hashFields("risc0-verifier-epoch",[parametersHash.toLowerCase(),imageId.toLowerCase()]);
}

interface Risc0ProverOutput {
  prover_job_id?: string;
  image_id: Hex;
  journal_digest: Hex;
  journal_path: string;
  seal_digest: Hex;
  seal_path: string;
}

interface ProverRun {
  error?: string;
  metadataPath: string;
  stderr: string;
  stdout: string;
  status: number | null;
}

export interface Risc0BatchSettlementResult {
  artifact: ProofArtifact;
  settlement: SettlementProof;
}

export async function createRisc0BatchSettlement(
  input: SettlementProofInput,
  root = process.cwd(),
): Promise<Risc0BatchSettlementResult> {
  const draft = prepareRisc0SettlementDraft(input);
  assertBatchSettlementCapacity(draft, input.match.executions.length);
  assertBatchExecutionBudget(input.match.executions.length);
  assertRisc0DeploymentImageId(root);
  const proverOutput = await runRisc0Prover(root, input, draft);
  if (proverOutput.image_id !== RISC0_BATCH_MATCH_IMAGE_ID) {
    throw new Error(
      `RISC0 batch-match image id mismatch: expected ${RISC0_BATCH_MATCH_IMAGE_ID}, received ${proverOutput.image_id}`,
    );
  }
  const expectedJournalDigest = batchSettlementPublicInputHash({
    ...draft,
    proof: proofMeta({
      proverJobId: proverOutput.prover_job_id,
      imageId: proverOutput.image_id,
      journalDigest: proverOutput.journal_digest,
      sealDigest: proverOutput.seal_digest,
    }),
  });
  if (proverOutput.journal_digest !== expectedJournalDigest) {
    throw new Error("RISC0 journal digest does not match batch settlement public input hash");
  }

  const proof = proofMeta({
    proverJobId: proverOutput.prover_job_id,
    imageId: proverOutput.image_id,
    journalDigest: proverOutput.journal_digest,
    sealDigest: proverOutput.seal_digest,
  });
  const artifact: ProofArtifact = {
    circuitId: RISC0_BATCH_MATCH_CIRCUIT_ID,
    circuitKey: RISC0_BATCH_MATCH_CIRCUIT_KEY,
    bytecodeHash: RISC0_BATCH_MATCH_CIRCUIT_HASH,
    proofHash: proverOutput.seal_digest,
    proofPath: proverOutput.seal_path,
    publicInputsHash: proverOutput.journal_digest,
    publicInputsPath: proverOutput.journal_path,
    vkHash: RISC0_STELLAR_VERIFIER_PARAMETERS_HASH,
    vkPath: join(root, "vendor/stellar-risc0-verifier/contracts/groth16-verifier/parameters.json"),
    witnessHash: inputHash(input),
  };

  return {
    artifact,
    settlement: {
      ...draft,
      proof,
    },
  };
}

export function prepareRisc0SettlementDraft(input: SettlementProofInput): Omit<BatchSettlement, "proof"> {
  assertMatchTranscript(input);
  batchEntryFundingIndex({ entryFundingIndex: input.market.fundingIndex });

  const newCommitments = input.match.fills.map((fill) => fill.positionCommitment);
  const settlementDigest = risc0SettlementDigest(input, newCommitments);
  const intentByCommitment = new Map(input.intents.map((intent) => [intent.intentCommitment, intent]));
  const residualBySource = new Map(input.match.residuals.map((residual) => [residual.sourceIntentCommitment, residual]));
  const matchingPayloadCommitments = input.match.orderUpdates.map((update) => {
    const intent = intentByCommitment.get(update.intentCommitment);
    if (!intent) throw new Error("filled intent private payload is missing");
    return matchingPayloadCommitment(intent);
  });
  const residualCommitments = input.match.orderUpdates.map((update) => update.residualCommitment ?? "0x0" as Hex);
  const residualMargins = input.match.orderUpdates.map((update) => residualBySource.get(update.intentCommitment)?.margin ?? 0n);
  const residualPayloadCommitments = input.match.orderUpdates.map((update) => {
    const residual = residualBySource.get(update.intentCommitment);
    if (Boolean(residual) !== Boolean(update.residualCommitment)) {
      throw new Error("residual private payload does not match order update");
    }
    if (residual && residual.intentCommitment !== update.residualCommitment) {
      throw new Error("residual commitment does not match order update");
    }
    return residual ? matchingPayloadCommitment(residual) : "0x0" as Hex;
  });

  const draft = {
    aggregateVolume: input.match.aggregateVolume,
    batchId: input.batchId,
    entryFundingIndex: input.market.fundingIndex,
    fillCount: input.match.fills.length,
    feeConfigHash: FEE_CONFIG_HASH,
    grossTakerFee: input.match.fees.grossTakerFee,
    makerRebate: input.match.fees.makerRebate,
    insuranceFee: input.match.fees.insurance,
    treasuryFee: input.match.fees.treasury,
    makerIntents: input.match.executions.map((execution) => execution.makerIntentCommitment),
    takerIntents: input.match.executions.map((execution) => execution.takerIntentCommitment),
    matchTranscriptDigest: input.match.matchTranscriptDigest,
    marginChangeCommitments: input.match.marginChangeCommitments,
    matchingPayloadCommitments,
    marketId: input.market.marketId,
    newCommitments,
    openInterestDelta: input.match.openInterestDelta,
    orderUpdates: input.match.orderUpdates,
    residualSize: input.match.residualSize,
    residualCommitments,
    residualMargins,
    residualPayloadCommitments,
    settlementDigest,
    spentNullifiers: input.match.spentNullifiers,
  };

  return draft;
}

function proofMeta(receipt: {
  proverJobId?: string;
  imageId: Hex;
  journalDigest: Hex;
  sealDigest: Hex;
}): ProofMeta {
  return {
    proverJobId: receipt.proverJobId,
    circuitHash: RISC0_BATCH_MATCH_CIRCUIT_HASH,
    circuitId: RISC0_BATCH_MATCH_CIRCUIT_ID,
    circuitKey: RISC0_BATCH_MATCH_CIRCUIT_KEY,
    imageId: receipt.imageId,
    journalDigest: receipt.journalDigest,
    proofDigest: receipt.sealDigest,
    proofSystem: "risc0-groth16",
    publicInputHash: receipt.journalDigest,
    sealDigest: receipt.sealDigest,
    verifierHash: RISC0_STELLAR_VERIFIER_HASH,
  };
}

function risc0SettlementDigest(input: SettlementProofInput, newCommitments: Hex[]): Hex {
  return hashFields("risc0-settlement", [
    input.batchId,
    input.market.marketId,
    input.match.matchTranscriptDigest,
    input.match.orderUpdates.map((update) => {
      const normalized: {
        intentCommitment: Hex;
        residualCommitment?: Hex;
        status: string;
      } = {
        intentCommitment: update.intentCommitment,
        status: update.status,
      };
      if (update.residualCommitment) normalized.residualCommitment = update.residualCommitment;
      return normalized;
    }),
    newCommitments,
    input.match.marginChangeCommitments,
    input.match.spentNullifiers,
    input.match.aggregateVolume,
    input.match.openInterestDelta,
    input.match.residualSize,
  ]);
}

function normalizeHex(value: Hex): Hex {
  if (value === "0x0") return value;
  return value.startsWith("0x") ? (`0x${value.slice(2).toLowerCase()}` as Hex) : value;
}

const PRIVATE_PROVER_RUNS = new Map<string, { digest: Hex; work: Promise<Risc0ProverOutput> }>();

export async function runRisc0Prover(
  root: string,
  input: SettlementProofInput,
  draft: Omit<BatchSettlement, "proof">,
  runProver: Risc0ProverRunner = defaultProverRunner(),
): Promise<Risc0ProverOutput> {
  const proofDir = join(root, ".pnlx", "risc0", safeName(`${input.batchId}-${input.market.marketId}`));
  const digest = inputHash(input);
  const active = PRIVATE_PROVER_RUNS.get(proofDir);
  if (active) {
    if (active.digest !== digest) throw new Error("conflicting prover witness; reconciliation required");
    return active.work;
  }
  const work = Promise.resolve().then(async () => {
    for (const path of [join(root, ".pnlx"), join(root, ".pnlx", "risc0"), proofDir]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      if (!lstatSync(path).isDirectory()) throw new Error("prover directory must not be a symlink");
      chmodSync(path, 0o700);
    }
    const inputPath = join(proofDir, "input.json");
    try {
      // Remove a previous interrupted run's scratch input, including on cache hits.
      rmSync(inputPath, { force: true });
      const expectedSelector = expectedRisc0Selector(root);
      const cachedOutput = readRisc0ProverOutput(join(proofDir, "proof.json"), expectedSelector);
      if (cachedOutput) return cachedOutput;
      writeFileSync(inputPath, `${JSON.stringify(toProverInput(input, draft), bigintReplacer, 2)}\n`, {
        flag: "wx", mode: 0o600,
      });
      const result = await runProver(root, inputPath, proofDir);
      if (result.status !== 0) {
        const reason = result.error === "prover deadline exceeded" ||
            result.error?.startsWith("RunPod prover failed") || result.error?.startsWith("CPU wrap service failed")
          ? result.error
          : "prover execution failed";
        // Child output can contain witness data or input URLs. Never send it to API errors/logs.
        throw new Error(`RISC0 Groth16 batch prover failed: ${reason} (status ${result.status ?? "unknown"})`);
      }
      const output = readRisc0ProverOutput(result.metadataPath, expectedSelector);
      if (!output) throw new Error("RISC0 proof metadata was not written");
      return output;
    } finally {
      rmSync(inputPath, { force: true });
    }
  });
  PRIVATE_PROVER_RUNS.set(proofDir, { digest, work });
  try { return await work; }
  finally { if (PRIVATE_PROVER_RUNS.get(proofDir)?.work === work) PRIVATE_PROVER_RUNS.delete(proofDir); }
}

function readRisc0ProverOutput(
  metadataPath: string,
  expectedSelector: string,
): Risc0ProverOutput | undefined {
  if (!existsSync(metadataPath)) return undefined;
  const output = JSON.parse(readFileSync(metadataPath, "utf8")) as Risc0ProverOutput;
  assertHex32(output.image_id, "RISC0 image id");
  assertHex32(output.journal_digest, "RISC0 journal digest");
  assertHex32(output.seal_digest, "RISC0 seal digest");
  if (!existsSync(output.seal_path)) throw new Error(`RISC0 seal was not written: ${output.seal_path}`);
  if (!existsSync(output.journal_path)) throw new Error(`RISC0 journal was not written: ${output.journal_path}`);
  validateRisc0Seal(readFileSync(output.seal_path), expectedSelector);
  if (sha256File(output.seal_path) !== output.seal_digest) throw new Error("RISC0 seal digest mismatch");
  if (sha256File(output.journal_path) !== output.journal_digest) throw new Error("RISC0 journal digest mismatch");
  return output;
}

export function validateRisc0Seal(seal: Uint8Array, expectedSelector: string): void {
  const selector = expectedSelector.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(selector) || selector === "00000000") {
    throw new Error("RISC0 Groth16 selector is not configured correctly");
  }
  if (seal.byteLength !== RISC0_GROTH16_SEAL_BYTES) {
    throw new Error(
      `RISC0 Groth16 seal must be ${RISC0_GROTH16_SEAL_BYTES} bytes; received ${seal.byteLength}`,
    );
  }
  const actualSelector = Buffer.from(seal.subarray(0, 4)).toString("hex");
  if (actualSelector !== selector) {
    throw new Error(
      `RISC0 Groth16 seal selector mismatch: expected ${selector}, received ${actualSelector}`,
    );
  }
  if (seal.every((value) => value === 0)) {
    throw new Error("RISC0 Groth16 seal cannot be all zero bytes");
  }
}

export function assertRisc0DeploymentImageId(root: string): void {
  const deployment = readRisc0Deployment(root);
  assertHex32(deployment.risc0BatchMatchImageId, "deployed RISC0 batch-match image id");
  if (deployment.risc0BatchMatchImageId.toLowerCase() !== RISC0_BATCH_MATCH_IMAGE_ID) {
    throw new Error(
      `RISC0 deployment image id mismatch: expected ${RISC0_BATCH_MATCH_IMAGE_ID}, deployed ${deployment.risc0BatchMatchImageId}`,
    );
  }
}

function expectedRisc0Selector(root: string): string {
  const deployment = readRisc0Deployment(root);
  const selector = deployment.risc0VerifierStack?.selector;
  if (typeof selector !== "string") {
    throw new Error("RISC0 deployment registry is missing the Groth16 selector");
  }
  return selector;
}

function readRisc0Deployment(root: string): {
  risc0BatchMatchImageId?: unknown;
  risc0VerifierStack?: { selector?: unknown };
} {
  const deploymentPath = process.env.STELLAR_DEPLOYMENT_FILE || "deployments/testnet.json";
  const absolutePath = deploymentPath.startsWith("/") ? deploymentPath : join(root, deploymentPath);
  if (!existsSync(absolutePath)) {
    throw new Error(`RISC0 deployment registry was not found: ${absolutePath}`);
  }
  return JSON.parse(readFileSync(absolutePath, "utf8"));
}

function assertHex32(value: unknown, label: string): asserts value is Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} must be bytes32 hex`);
  }
}

function batchMatchImageId(): Hex {
  const path = join(process.cwd(), "risc0/batch-match/image-id.json");
  const value = JSON.parse(readFileSync(path, "utf8")) as { imageId?: unknown };
  assertHex32(value.imageId, "RISC0 batch-match image id");
  return value.imageId.toLowerCase() as Hex;
}

// Operators run one active matcher process per signer; this gate is local to that process.
let proverSlotTurn = Promise.resolve();

async function acquireProverSlot(): Promise<() => void> {
  const previous = proverSlotTurn;
  let release!: () => void;
  proverSlotTurn = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

export type Risc0ProverRunner = (
  root: string, inputPath: string, proofDir: string,
) => Promise<ProverRun>;

function runpodConfigured(): boolean {
  return Boolean(process.env.RUNPOD_API_KEY && process.env.RUNPOD_ENDPOINT_ID);
}

export function defaultProverRunner(): Risc0ProverRunner {
  const raw = process.env.PNLX_PROVER_BACKEND ?? "";
  const backend = raw === "" ? (runpodConfigured() ? "runpod" : "local") : raw;
  if (backend === "runpod") {
    if (!runpodConfigured()) {
      throw new Error("RUNPOD_API_KEY and RUNPOD_ENDPOINT_ID are required for the RunPod prover backend");
    }
    return runRunpodProver;
  }
  if (backend === "local") return runLocalProver;
  throw new Error(`PNLX_PROVER_BACKEND=${raw} is not supported; use runpod or local`);
}

export async function runRunpodProver(
  _root: string, inputPath: string, proofDir: string,
  runtime: { timeoutMs?: number; wrapTimeoutMs?: number; wrapCommand?: { command: string; args: string[] } } = {},
): Promise<ProverRun> {
  const timeoutMs = runtime.timeoutMs ?? Number(process.env.PNLX_RISC0_PROVER_TIMEOUT_MS ?? 65 * 60_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("invalid RISC0 prover deadline");
  const endpointId = process.env.RUNPOD_ENDPOINT_ID ?? "";
  const apiKey = process.env.RUNPOD_API_KEY ?? "";
  if (!endpointId || !apiKey) {
    throw new Error("RUNPOD_ENDPOINT_ID and RUNPOD_API_KEY are required for the RunPod prover");
  }
  const releaseSlot = await acquireProverSlot();
  try {
    const auth = process.env.PNLX_WORKER_AUTH_TOKEN;
    const includeErrorTrace = consumeRunpodDiagnosticOnce();
    const submitted = await runpodApi(endpointId, apiKey, "POST", "runsync", {
      input: {
        input_json_b64: readFileSync(inputPath).toString("base64"),
        ...(auth ? { auth } : {}),
        ...(includeErrorTrace ? { include_error_trace: true } : {}),
      },
    });
    const settled = await settleRunpodJob(endpointId, apiKey, submitted, timeoutMs);
    const output = settled.output ?? {};
    const errorCode = typeof output.error_code === "string"
      ? output.error_code
      : typeof output.status === "string" && output.status !== "COMPLETED"
        ? output.status
        : undefined;
    if (!settled.completed || errorCode) {
      const trace = includeErrorTrace && typeof output.error_trace === "string"
        ? output.error_trace
        : "";
      const tracePath = saveRunpodErrorTrace(proofDir, trace);
      const stage = typeof output.stage === "string" ? ` at ${output.stage}` : "";
      const code = errorCode ? ` (${errorCode})` : "";
      return {
        error: `${settled.timedOut ? "prover deadline exceeded" : `RunPod prover failed${code}${stage}`}${tracePath ? "; diagnostic trace saved privately" : ""}`,
        metadataPath: join(proofDir, "proof.json"),
        stderr: "",
        stdout: "",
        status: typeof output.exit_code === "number" && output.exit_code !== 0 ? output.exit_code : 1,
      };
    }
    const receiptBytes = decodeRunpodBytes(output.receipt_b64, "receipt");
    const journalBytes = decodeRunpodBytes(output.journal_b64, "journal");
    const imageId = typeof output.image_id === "string" ? output.image_id : "";
    if (!imageId) throw new Error("runpod prover response is missing the guest image id");
    if (imageId.toLowerCase() !== RISC0_BATCH_MATCH_IMAGE_ID) {
      throw new Error("runpod prover response image id mismatch");
    }
    const journalDigest = bufferDigest(journalBytes);
    const receiptDigest = bufferDigest(receiptBytes);
    if (typeof output.journal_digest !== "string" || output.journal_digest.toLowerCase() !== journalDigest) {
      throw new Error("runpod prover response journal digest mismatch");
    }
    if (typeof output.receipt_digest !== "string" || output.receipt_digest.toLowerCase() !== receiptDigest) {
      throw new Error("runpod prover response receipt digest mismatch");
    }
    const receiptPath = join(proofDir, "receipt.json");
    writeFileSync(receiptPath, receiptBytes, { mode: 0o600 });
    const wrapTimeoutMs = runtime.wrapTimeoutMs ?? Number(process.env.PNLX_RISC0_WRAP_TIMEOUT_MS ?? 30 * 60_000);
    if (!Number.isSafeInteger(wrapTimeoutMs) || wrapTimeoutMs <= 0) throw new Error("invalid RISC0 wrap deadline");
    if (runtime.wrapCommand) {
      const wrap = await runProverProcess(_root, runtime.wrapCommand, proofDir, wrapTimeoutMs);
      if (wrap.status !== 0) {
        return {
          error: wrap.error === "prover deadline exceeded" ? wrap.error : "CPU wrap service failed",
          metadataPath: join(proofDir, "proof.json"),
          stderr: "",
          stdout: "",
          status: 1,
        };
      }
    } else {
      const socketPath = process.env.PNLX_RISC0_WRAP_SOCKET;
      if (!socketPath) {
        return {
          error: "CPU wrap service failed: PNLX_RISC0_WRAP_SOCKET is required",
          metadataPath: join(proofDir, "proof.json"),
          stderr: "",
          stdout: "",
          status: 1,
        };
      }
      try {
        const wrapped = await requestCpuWrapService(socketPath, receiptBytes, imageId, wrapTimeoutMs);
        if (wrapped.image_id.toLowerCase() !== RISC0_BATCH_MATCH_IMAGE_ID) {
          throw new Error("wrapped image id mismatch");
        }
        const wrappedJournal = decodeRunpodBytes(wrapped.journal_b64, "wrapped journal");
        const sealBytes = decodeRunpodBytes(wrapped.seal_b64, "Groth16 seal");
        if (!wrappedJournal.equals(journalBytes)) throw new Error("wrapped journal does not match RunPod journal");
        if (wrapped.journal_digest.toLowerCase() !== bufferDigest(wrappedJournal)) {
          throw new Error("wrapped journal digest mismatch");
        }
        if (wrapped.seal_digest.toLowerCase() !== bufferDigest(sealBytes)) {
          throw new Error("wrapped seal digest mismatch");
        }
        const journalPath = join(proofDir, "journal.bin");
        const sealPath = join(proofDir, "seal.bin");
        writeFileSync(journalPath, wrappedJournal, { mode: 0o600 });
        writeFileSync(sealPath, sealBytes, { mode: 0o600 });
        writeFileSync(join(proofDir, "proof.json"), `${JSON.stringify({
          image_id: wrapped.image_id,
          journal_digest: wrapped.journal_digest,
          journal_path: journalPath,
          seal_digest: wrapped.seal_digest,
          seal_path: sealPath,
        }, null, 2)}\n`, { mode: 0o600 });
      } catch (error) {
        return {
          error: error instanceof Error && error.message === "prover deadline exceeded"
            ? error.message
            : `CPU wrap service failed${error instanceof Error ? `: ${error.message}` : ""}`,
          metadataPath: join(proofDir, "proof.json"),
          stderr: "",
          stdout: "",
          status: 1,
        };
      }
    }
    // Keep the RunPod job id traceable on the final artifact contract.
    if (settled.jobId) {
      const metadataPath = join(proofDir, "proof.json");
      const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as Record<string, unknown>;
      metadata.prover_job_id = settled.jobId;
      writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    }
    return { metadataPath: join(proofDir, "proof.json"), stderr: "", stdout: "", status: 0 };
  } finally {
    releaseSlot();
  }
}

function decodeRunpodBytes(value: unknown, label: string): Buffer {
  if (typeof value !== "string" || value === "") {
    throw new Error(`runpod prover response is missing ${label} bytes`);
  }
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value) throw new Error(`runpod prover response has invalid ${label} bytes`);
  return bytes;
}

function bufferDigest(value: Uint8Array): string {
  return `0x${createHash("sha256").update(value).digest("hex")}`;
}

interface CpuWrapServiceResponse {
  image_id: string;
  journal_b64: string;
  journal_digest: string;
  seal_b64: string;
  seal_digest: string;
}

function requestCpuWrapService(
  socketPath: string,
  receipt: Buffer,
  imageId: string,
  timeoutMs: number,
): Promise<CpuWrapServiceResponse> {
  const body = Buffer.from(JSON.stringify({ image_id: imageId, receipt_b64: receipt.toString("base64") }));
  return new Promise((resolve, reject) => {
    let responseBytes = 0;
    const chunks: Buffer[] = [];
    const request = httpRequest({
      socketPath,
      path: "/wrap",
      method: "POST",
      headers: {
        "Content-Length": String(body.length),
        "Content-Type": "application/json",
      },
    }, (response) => {
      response.on("data", (chunk: Buffer) => {
        responseBytes += chunk.length;
        if (responseBytes > 128 * 1024 * 1024) {
          request.destroy(new Error("CPU wrap service response is too large"));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        let payload: Record<string, unknown>;
        try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; }
        catch { reject(new Error("CPU wrap service returned invalid JSON")); return; }
        if (response.statusCode !== 200) {
          const code = typeof payload.error_code === "string" ? payload.error_code : "REQUEST_FAILED";
          reject(new Error(`CPU wrap service returned ${code}`));
          return;
        }
        if (typeof payload.image_id !== "string" || typeof payload.journal_b64 !== "string" ||
            typeof payload.journal_digest !== "string" || typeof payload.seal_b64 !== "string" ||
            typeof payload.seal_digest !== "string") {
          reject(new Error("CPU wrap service response is incomplete"));
          return;
        }
        resolve({
          image_id: payload.image_id,
          journal_b64: payload.journal_b64,
          journal_digest: payload.journal_digest,
          seal_b64: payload.seal_b64,
          seal_digest: payload.seal_digest,
        });
      });
    });
    request.setTimeout(timeoutMs + 60_000, () => request.destroy(new Error("prover deadline exceeded")));
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.message === "prover deadline exceeded") reject(error);
      else reject(new Error(`CPU wrap service request failed${error.code ? ` (${error.code})` : ""}`));
    });
    request.end(body);
  });
}

export interface CpuWrapServiceHealth {
  ok: boolean;
  detail: string;
}

export function checkCpuWrapService(socketPath: string | undefined, timeoutMs = 3_000): Promise<CpuWrapServiceHealth> {
  if (!socketPath) return Promise.resolve({ ok: false, detail: "PNLX_RISC0_WRAP_SOCKET is not configured" });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (health: CpuWrapServiceHealth) => {
      if (settled) return;
      settled = true;
      resolve(health);
    };
    const request = httpRequest({ socketPath, path: "/health", method: "GET" }, (response) => {
      response.resume();
      const status = response.statusCode ?? 0;
      if (status === 200) finish({ ok: true, detail: "reachable" });
      else if (status === 501) finish({ ok: true, detail: "reachable; service has no health endpoint" });
      else finish({ ok: false, detail: `wrap service returned HTTP ${status}` });
    });
    request.setTimeout(timeoutMs, () => {
      finish({ ok: false, detail: "wrap service health check timed out" });
      request.destroy();
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      finish({ ok: false, detail: `wrap service unreachable${error.code ? ` (${error.code})` : ""}` });
    });
    request.end();
  });
}

interface RunpodJobResponse {
  id?: string;
  status?: string;
  output?: Record<string, unknown>;
}

interface SettledRunpodJob {
  completed: boolean;
  timedOut: boolean;
  jobId?: string;
  output?: Record<string, unknown>;
}

async function runpodApi(
  endpointId: string, apiKey: string,
  method: "POST" | "GET", path: string, body?: unknown,
): Promise<RunpodJobResponse> {
  const response = await fetch(`https://api.runpod.ai/v2/${endpointId}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    // The response body can echo witness material; never include it in errors.
    throw new Error(`runpod ${path} request failed with status ${response.status}`);
  }
  return await response.json() as RunpodJobResponse;
}

async function settleRunpodJob(
  endpointId: string, apiKey: string, job: RunpodJobResponse, timeoutMs: number,
): Promise<SettledRunpodJob> {
  const deadline = Date.now() + timeoutMs;
  let current = job;
  for (;;) {
    if (current.status === "COMPLETED" || current.status === "FAILED" ||
        current.status === "CANCELLED" || current.status === "TIMED_OUT") {
      return {
        completed: current.status === "COMPLETED",
        timedOut: false,
        jobId: current.id,
        output: current.output,
      };
    }
    if (Date.now() >= deadline) {
      return { completed: false, timedOut: true, jobId: current.id };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    current = await runpodApi(endpointId, apiKey, "GET", `status/${current.id ?? ""}`);
  }
}

// Spawns a local prover process (full prove, or --wrap of a succinct receipt)
// with the shared deadline, artifact polling and process-group teardown.
async function runProverProcess(
  root: string,
  target: { command: string; args: string[] },
  proofDir: string,
  timeoutMs: number,
): Promise<ProverRun> {
  return await new Promise((resolve) => {
    const metadataPath = join(proofDir, "proof.json");
    const child = spawn(target.command, target.args, {
      cwd: root,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        PATH: risc0ToolPath(process.env.HOME || "", process.env.PATH),
        PNLX_EXPECTED_BATCH_MATCH_IMAGE_ID: RISC0_BATCH_MATCH_IMAGE_ID,
        RISC0_DEV_MODE: "0",
      },
    });
    let stdout = "";
    let stderr = "";
    let resolved = false;
    const deadline = setTimeout(() => finish({
      error: "prover deadline exceeded", metadataPath, stderr, stdout, status: null,
    }), timeoutMs);
    const completionTimer = setInterval(() => {
      if (risc0ProofMetadataReady(metadataPath)) finish({ metadataPath, stderr, stdout, status: 0 });
    }, 250);
    completionTimer.unref?.();

    function finish(result: ProverRun): void {
      if (resolved) return;
      resolved = true;
      clearTimeout(deadline);
      clearInterval(completionTimer);
      // Cargo can spawn the host binary; terminate the whole local process group.
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch { child.kill("SIGKILL"); }
      }
      resolve(result);
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-16_384); });
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
    child.on("error", () => finish({
      error: "prover process failed to start", metadataPath, stderr, stdout, status: null,
    }));
    child.on("close", (status) => finish({ metadataPath, stderr, stdout, status }));
  });
}

export async function runLocalProver(
  root: string, inputPath: string, proofDir: string,
  runtime: { command?: { command: string; args: string[] }; timeoutMs?: number } = {},
): Promise<ProverRun> {
  const timeoutMs = runtime.timeoutMs ?? Number(process.env.PNLX_RISC0_PROVER_TIMEOUT_MS ?? 65 * 60_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("invalid RISC0 prover deadline");
  const releaseSlot = await acquireProverSlot();
  try {
    const target = runtime.command ?? localProverCommand(root, inputPath, proofDir);
    return await runProverProcess(root, target, proofDir, timeoutMs);
  } finally {
    releaseSlot();
  }
}

function localProverInvocation(
  root: string,
  proverArgs: string[],
): { command: string; args: string[] } {
  const binary = join(root, "risc0/batch-match/target/release/pnlx-risc0-batch-match-prover");
  if (process.env.PNLX_RISC0_FORCE_CARGO_RUN !== "1" && prebuiltProverIsFresh(root, binary)) {
    return { args: proverArgs, command: binary };
  }
  return {
    args: [
      "run",
      "--release",
      "--manifest-path",
      join(root, "risc0/batch-match/host/Cargo.toml"),
      "--",
      ...proverArgs,
    ],
    command: "cargo",
  };
}

function localProverCommand(
  root: string,
  inputPath: string,
  proofDir: string,
): { command: string; args: string[] } {
  return localProverInvocation(root, [inputPath, proofDir]);
}

function prebuiltProverIsFresh(root: string, binary: string): boolean {
  if (!existsSync(binary)) return false;
  const builtAt = statSync(binary).mtimeMs;
  const watched = [
    join(root, "risc0/batch-match/Cargo.lock"),
    join(root, "risc0/batch-match/host/Cargo.toml"),
    join(root, "risc0/batch-match/host/src"),
    join(root, "risc0/batch-match/core/Cargo.toml"),
    join(root, "risc0/batch-match/core/src"),
    join(root, "risc0/batch-match/methods/Cargo.toml"),
    join(root, "risc0/batch-match/methods/build.rs"),
    join(root, "risc0/batch-match/methods/src"),
    join(root, "risc0/batch-match/methods/guest/Cargo.toml"),
    join(root, "risc0/batch-match/methods/guest/src"),
  ];
  for (const path of watched) {
    if (!existsSync(path)) continue;
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (statSync(join(path, entry)).mtimeMs > builtAt) return false;
      }
      continue;
    }
    if (stat.mtimeMs > builtAt) return false;
  }
  return true;
}

export function risc0ProofMetadataReady(metadataPath: string): boolean {
  if (!existsSync(metadataPath)) return false;
  try {
    const output = JSON.parse(readFileSync(metadataPath, "utf8")) as Partial<Risc0ProverOutput>;
    return typeof output.journal_path === "string" &&
      typeof output.seal_path === "string" &&
      existsSync(output.journal_path) &&
      existsSync(output.seal_path);
  } catch {
    return false;
  }
}

function risc0ToolPath(home: string, existingPath = ""): string {
  return [
    home ? join(home, ".cargo", "bin") : "",
    existingPath,
  ].filter(Boolean).join(delimiter);
}

export function toProverInput(input: SettlementProofInput, draft: Omit<BatchSettlement, "proof">) {
  if (batchEntryFundingIndex(draft) !== input.market.fundingIndex) {
    throw new Error("batch entry funding index does not match witness market");
  }
  return {
    batch_id: input.batchId,
    expected: {
      aggregate_volume: draft.aggregateVolume,
      batch_id: draft.batchId,
      funding_index: draft.entryFundingIndex,
      fill_count: draft.fillCount,
      fee_config_hash: draft.feeConfigHash,
      gross_taker_fee: draft.grossTakerFee,
      maker_rebate: draft.makerRebate,
      insurance_fee: draft.insuranceFee,
      treasury_fee: draft.treasuryFee,
      maker_intents: draft.makerIntents,
      taker_intents: draft.takerIntents,
      margin_change_commitments: draft.marginChangeCommitments,
      matching_payload_commitments: draft.matchingPayloadCommitments,
      residual_commitments: draft.residualCommitments,
      residual_payload_commitments: draft.residualPayloadCommitments,
      residual_margins: draft.residualMargins.map(String),
      market_id: draft.marketId,
      match_transcript_digest: draft.matchTranscriptDigest,
      new_commitments: draft.newCommitments,
      open_interest_delta: draft.openInterestDelta,
      order_updates: draft.orderUpdates.map((update) => ({
        intent_commitment: update.intentCommitment,
        residual_commitment: update.residualCommitment,
        status: update.status,
      })),
      residual_size: draft.residualSize,
      settlement_digest: draft.settlementDigest,
      spent_nullifiers: draft.spentNullifiers,
    },
    intents: input.intents.map((intent) => ({
      batch_id: intent.batchId,
      intent_commitment: intent.intentCommitment,
      limit_price: intent.limitPrice,
      margin: intent.margin,
      market_id: intent.marketId,
      note_change_commitment: intent.noteChangeCommitment,
      note_nullifier: intent.noteNullifier,
      owner_commitment: intent.ownerCommitment,
      owner_digest: intent.ownerDigest,
      position_seed: intent.positionSeed,
      signed_size: intent.signedSize,
      source_intent_commitment: intent.sourceIntentCommitment,
    })),
    market: {
      funding_index: input.market.fundingIndex,
      initial_margin_rate: input.market.initialMarginRate,
      market_id: input.market.marketId,
      max_leverage: input.market.maxLeverage,
    },
  };
}

function assertMatchTranscript(input: SettlementProofInput): void {
  const expected = matchTranscriptDigest(input.match);
  if (input.match.matchTranscriptDigest !== expected) {
    throw new Error("match transcript digest mismatch");
  }
}

function sourceHash(relativePath: string): Hex {
  const root = process.cwd();
  const base = join(root, relativePath);
  if (!existsSync(base)) throw new Error(`missing RISC0 source path: ${base}`);
  const hash = createHash("sha256");
  for (const path of walk(base)) {
    const relative = path.slice(base.length + 1);
    if (relative.startsWith("target/") || relative.includes("/target/")) continue;
    hash.update(relative);
    hash.update("\0");
    hash.update(readFileSync(path));
    hash.update("\0");
  }
  return `0x${hash.digest("hex")}`;
}

function walk(path: string): string[] {
  if (!existsSync(path)) return [];
  const entries = readdirSync(path, { withFileTypes: true });
  return entries
    .flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory() && (entry.name === "target" || entry.name === ".git")) return [];
      if (entry.isDirectory()) return walk(child);
      return entry.isFile() ? [child] : [];
    })
    .sort();
}

function fileHash(relativePath: string): Hex {
  const path = join(process.cwd(), relativePath);
  if (!existsSync(path)) throw new Error(`missing RISC0 verifier parameter file: ${path}`);
  return sha256File(path);
}

function sha256File(path: string): Hex {
  return `0x${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function inputHash(input: SettlementProofInput): Hex {
  return hashFields("risc0-batch-witness", [
    input.batchId,
    input.market.marketId,
    input.market.fundingIndex,
    input.intents,
  ]);
}

function safeName(value: string): string {
  const clean = value.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  return clean || "batch";
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
