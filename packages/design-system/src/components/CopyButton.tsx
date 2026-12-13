import { Copy } from "lucide-react";
import { useCopy } from "../lib/use-copy";
import { Button } from "./Button";

/** Internal: a Copy button that announces "Copied" (TextInput, SecretField, Notice). */
export function CopyButton({
  text,
  onCopy,
  size = "md",
}: {
  text: string;
  onCopy?: () => void;
  size?: "sm" | "md";
}) {
  const { copied, copy } = useCopy(onCopy);
  return (
    <>
      <Button icon={Copy} size={size} onClick={() => copy(text)}>
        {copied ? "Copied" : "Copy"}
      </Button>
      <span role="status" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}
