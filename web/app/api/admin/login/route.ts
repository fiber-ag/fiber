import { login } from "@/lib/admin";

export const dynamic = "force-dynamic";

export const POST = (req: Request) => login(req);
