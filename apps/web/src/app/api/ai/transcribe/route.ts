import { NextResponse } from "next/server";
import { transcribeAudio } from "@/lib/ai-docs";
import { requireApiWriter } from "@/lib/api/validation";

/** Must be a literal for Next.js route config. */
export const maxDuration = 60;

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export async function POST(request: Request) {
  const { response } = await requireApiWriter();
  if (response) return response;

  const formData = await request.formData();
  const file = formData.get("audio");

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "No audio file provided" }, { status: 400 });
  }

  if (file.size === 0) {
    return NextResponse.json({ error: "Audio file is empty" }, { status: 400 });
  }

  if (file.size > MAX_AUDIO_BYTES) {
    return NextResponse.json({ error: "Audio file is too large (max 25 MB)" }, { status: 400 });
  }

  try {
    const text = await transcribeAudio(file, file.name || "recording.webm");
    return NextResponse.json({ text });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Transcription failed";
    const status = message.toLowerCase().includes("timed out") ? 504 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
