// Entry_Catalogue: exactly two entries, defined in code (Requirement 1.1).

export type EntryId = "bec" | "bec-planted";

export interface CatalogueEntry {
  id: EntryId;
  name: string;
  description: string;
  contract: string;
  address: string;
  network: string;
  solcVersion: string;
  optimizer: boolean;
  causeOfDeath: string;
  plantedBugDemonstration: boolean;
}

export const ENTRY_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const ENTRY_IDS: readonly EntryId[] = Object.freeze(["bec", "bec-planted"] as const);

const BEC_FIELDS = {
  contract: "BecToken",
  address: "0xC5d105E63711398aF9bbff092d4B6769C82F793D",
  network: "ethereum-mainnet",
  solcVersion: "0.4.19",
  optimizer: false,
  causeOfDeath: "batchOverflow, 2018",
} as const;

function build(): CatalogueEntry[] {
  return [
    {
      id: "bec",
      name: "BeautyChain (BEC)",
      description:
        "The BeautyChain token that died in April 2018 when batchTransfer overflowed. The séance fuzzes the original bytecode against the golden Solidity 0.8 port.",
      ...BEC_FIELDS,
      plantedBugDemonstration: false,
    },
    {
      id: "bec-planted",
      name: "BeautyChain (BEC), planted bug",
      description:
        "A demonstration. The port is the golden BEC port with the transferFrom allowance decrement removed on purpose, so the séance is expected to report a port bug.",
      ...BEC_FIELDS,
      plantedBugDemonstration: true,
    },
  ];
}

/** Returns fresh copies on every call: `bec` then `bec-planted`. */
export function catalogue(): readonly CatalogueEntry[] {
  return build();
}

export function isEntryId(s: unknown): s is EntryId {
  return (
    typeof s === "string" &&
    s.length >= 1 &&
    s.length <= 32 &&
    ENTRY_ID_PATTERN.test(s) &&
    (ENTRY_IDS as readonly string[]).includes(s)
  );
}
