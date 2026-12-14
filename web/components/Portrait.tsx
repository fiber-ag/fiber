import { Avatar } from "./Avatar";

const tones = [
  "bg-[#82baff] text-[#133e78]",
  "bg-[#75e6bf] text-[#115240]",
  "bg-[#c5a2ff] text-[#492883]",
  "bg-[#ffb4a3] text-[#7c3025]",
  "bg-[#92d6f3] text-[#144963]",
];

type Person = { id: string; name: string; image: string | null };

export function Portrait({ person, size = "card" }: { person: Person; size?: "card" | "profile" | "small" }) {
  const tone = Array.from(person.id).reduce((n, char) => (n * 31 + char.charCodeAt(0)) % tones.length, 0);
  const shape = {
    card: "aspect-square w-full text-[clamp(24px,3vw,44px)]",
    profile: "size-20 rounded-full text-2xl sm:size-28",
    small: "size-11 rounded-full text-sm",
  };
  return (
    <div className={`relative isolate grid shrink-0 place-items-center overflow-hidden ${shape[size]} ${tones[tone]}`}>
      <div className="absolute inset-0 bg-[radial-gradient(white_0.8px,transparent_1px)] bg-size-[10px_10px] opacity-40" />
      <Avatar
        name={person.name}
        image={person.image}
        portrait={size !== "small"}
        fallbackClassName="relative grid size-[48%] place-items-center rounded-full bg-white/50 font-semibold ring-1 ring-white/40"
        className="relative size-full object-[50%_32%] mix-blend-luminosity"
      />
    </div>
  );
}
