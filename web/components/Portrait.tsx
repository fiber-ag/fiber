import { Avatar } from "./Avatar";

type Person = { id: string; name: string; image: string | null };

export function Portrait({ person, size = "card" }: { person: Person; size?: "card" | "profile" | "small" }) {
  const shape = {
    card: "aspect-square w-full text-[clamp(24px,3vw,44px)]",
    profile: "size-20 rounded-full text-2xl sm:size-28",
    small: "size-11 rounded-full text-sm",
  };
  return (
    <div className={`grid shrink-0 place-items-center overflow-hidden bg-sunk ${shape[size]}`}>
      <Avatar
        name={person.name}
        image={person.image}
        portrait={size !== "small"}
        fallbackClassName="grid size-full place-items-center font-semibold text-ink-soft"
        className="size-full object-[50%_32%]"
      />
    </div>
  );
}
