import { Tabs as UiTabs, TabsList, TabsTrigger } from "./ui/tabs";

export interface TabsProps {
  /** At most five tabs (Tabs.md). `count` shows where attention may be needed. */
  items: { id: string; label: string; count?: number }[];
  value: string;
  onValueChange: (id: string) => void;
}

/** The tab list only; the screen renders the panel for `value`. */
export function Tabs({ items, value, onValueChange }: TabsProps) {
  return (
    <UiTabs value={value} onValueChange={(next) => onValueChange(String(next))}>
      <TabsList variant="line" className="h-auto gap-6 rounded-none border-b border-hf-subtle p-0">
        {items.map((item) => (
          <TabsTrigger
            key={item.id}
            value={item.id}
            className="flex-none gap-2 px-0 py-2 font-medium text-hf-secondary data-active:text-hf-primary"
          >
            {item.label}
            {item.count === undefined ? null : (
              <span className="rounded-full bg-hf-raised px-2 font-data text-small text-hf-secondary">
                {item.count}
              </span>
            )}
          </TabsTrigger>
        ))}
      </TabsList>
    </UiTabs>
  );
}
