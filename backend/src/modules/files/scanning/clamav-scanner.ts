import { connect, type Socket } from "node:net";
import {
  MalwareScanUnavailableError,
  MalwareScanner,
  type ScanVerdict,
} from "./malware-scanner.js";

/**
 * ClamAV, over clamd's INSTREAM command.
 *
 * Spoken directly rather than through a client library. The protocol is a length-prefixed
 * stream and a one-line reply, the daemon is the thing doing the actual work, and a library
 * here would add a dependency that parses untrusted-adjacent input on our behalf for no
 * capability we do not already have.
 *
 * Wire format: `zINSTREAM\0`, then repeating 4-byte big-endian chunk lengths followed by
 * that many bytes, terminated by a zero length. The reply is one line:
 *   - `stream: OK`
 *   - `stream: <Signature> FOUND`
 *   - `... ERROR` (including `INSTREAM size limit exceeded`)
 */
export type ClamAvConfig = {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  /** Must not exceed clamd's own StreamMaxLength, or it refuses mid-stream. */
  readonly maxBytes: number;
};

const CHUNK_SIZE = 64 * 1024;

export class ClamAvMalwareScanner extends MalwareScanner {
  readonly provider = "clamav";
  readonly enforcing = true;

  constructor(private readonly config: ClamAvConfig) {
    super();
  }

  async scan(body: Buffer): Promise<ScanVerdict> {
    if (body.byteLength > this.config.maxBytes) {
      // Refusing beats streaming something the daemon will abandon partway: a truncated
      // scan that returned OK would be a clean verdict on bytes nobody looked at.
      throw new MalwareScanUnavailableError(
        `Content exceeds the ${this.config.maxBytes} byte scanning limit.`,
      );
    }

    const reply = await this.exchange(body);
    if (/\bOK\s*$/.test(reply)) return { clean: true };

    const found = /^stream:\s*(.+?)\s+FOUND\s*$/i.exec(reply.trim());
    if (found) {
      // The signature name is scanner vocabulary, not file content, so it is safe to keep
      // and genuinely useful in an audit trail.
      return { clean: false, signature: found[1]!.slice(0, 200) };
    }
    // Anything else -- ERROR, a truncated reply, an unexpected line -- is an unusable
    // answer, never a clean one.
    throw new MalwareScanUnavailableError(`Scanner returned an unusable reply: ${reply.slice(0, 120)}`);
  }

  private exchange(body: Buffer): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let socket: Socket;
      let settled = false;
      const chunks: Buffer[] = [];

      const finish = (error: Error | null, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket?.destroy();
        if (error) reject(error);
        else resolve(value!);
      };

      const timer = setTimeout(
        () => finish(new MalwareScanUnavailableError("The malware scanner timed out.")),
        this.config.timeoutMs,
      );

      try {
        socket = connect({ host: this.config.host, port: this.config.port });
      } catch (error) {
        finish(new MalwareScanUnavailableError(`Could not reach the malware scanner: ${(error as Error).name}`));
        return;
      }

      socket.on("error", (error) =>
        finish(new MalwareScanUnavailableError(`Malware scanner connection failed: ${error.name}`)));
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => finish(null, Buffer.concat(chunks).toString("utf8")));
      socket.on("close", () => finish(new MalwareScanUnavailableError("The malware scanner closed without replying.")));

      socket.on("connect", () => {
        socket.write("zINSTREAM\0");
        for (let offset = 0; offset < body.byteLength; offset += CHUNK_SIZE) {
          const slice = body.subarray(offset, Math.min(offset + CHUNK_SIZE, body.byteLength));
          const header = Buffer.allocUnsafe(4);
          header.writeUInt32BE(slice.byteLength, 0);
          socket.write(header);
          socket.write(slice);
        }
        // Zero-length chunk terminates the stream and asks for the verdict.
        socket.write(Buffer.from([0, 0, 0, 0]));
      });
    });
  }
}
