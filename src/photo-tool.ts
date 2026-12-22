import { join } from "node:path";
import { logger } from "./logger.ts";

// Runs src/photos/tool.py, the copy of Kela helper's page cleaner. A missing Python or a picture it
// cannot open gives null: callers then keep what they have, so photos never depend on it.

export interface PhotoView {
	// Straightened and whitened, rather than the photo as it was taken
	clean: boolean;
	// Quarter turns clockwise
	turn: number;
}

// Shares (0 to 1) of the width and height of the page as shown
export interface DishBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export type PhotoJob =
	| { op: "page"; view: PhotoView }
	| { op: "dish"; view: PhotoView; box: DishBox }
	// The biggest photo printed on the page, if there is one
	| { op: "findDish"; turn: number }
	| { op: "picture" };

// Claude refuses much larger tool results
const MAX_RESULT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 60_000;
const TOOL = join(import.meta.dirname, "photos", "tool.py");

function details(job: PhotoJob): Record<string, unknown> {
	if (job.op === "picture") return {};
	if (job.op === "findDish") return { turn: job.turn };
	const { clean, turn } = job.view;
	if (job.op === "page") return { clean, turn };
	const { left, top, right, bottom } = job.box;
	return { clean, turn, box: [left, top, right, bottom] };
}

async function run(job: PhotoJob, photo: Uint8Array): Promise<Uint8Array | null> {
	const request = JSON.stringify({ op: job.op, with: details(job), maxBytes: MAX_RESULT_BYTES });
	try {
		const child = Bun.spawn([process.env.RUOKA_PYTHON || "python3", "-I", TOOL, request], {
			stdin: photo,
			stdout: "pipe",
			stderr: "pipe",
			timeout: TIMEOUT_MS,
			killSignal: "SIGKILL",
			// Pictures come from the web too, so the program gets none of the app's tokens. One thread
			// each: more reserve memory that counts towards the program's limit.
			env: {
				PATH: process.env.PATH ?? "",
				OPENBLAS_NUM_THREADS: "1",
				OPENCV_FOR_THREADS_NUM: "1",
			},
		});
		const [out, problem, code] = await Promise.all([
			new Response(child.stdout).bytes(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (code === 0 && out.length > 0) return out;
		// Most pages have no photo on them: nothing went wrong
		if (job.op === "findDish" && code === 3) return null;
		logger.warn({ op: job.op, code, problem: problem.trim().slice(-300) }, "Photo not processed");
	} catch (error) {
		logger.warn({ op: job.op, err: error }, "Photo tool could not start");
	}
	return null;
}

// One at a time: a full photo takes a few hundred MB, and the app may run on a Raspberry Pi
let queue: Promise<unknown> = Promise.resolve();
export function processPhoto(job: PhotoJob, photo: Uint8Array): Promise<Uint8Array | null> {
	const next = queue.then(() => run(job, photo));
	queue = next;
	return next;
}
