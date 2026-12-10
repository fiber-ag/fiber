import { speechToggle } from "@/lib/admin";
import { setSourceSpeech } from "@/lib/speech-sources";

export const dynamic = "force-dynamic";

/** The operator's speech switch, the same write as `fiber speech on|off`. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return speechToggle(req, (await params).id, setSourceSpeech);
}
