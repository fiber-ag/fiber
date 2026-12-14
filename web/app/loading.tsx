import { LogoSpinner } from "@/components/LogoSpinner";

export default function Loading() {
  return (
    <div className="grid min-h-[60vh] place-items-center">
      <LogoSpinner size={72} />
    </div>
  );
}
