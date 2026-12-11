import { useEffect, useState } from "react"
import { useAccount, useReadContract } from "wagmi"
import type { Address } from "viem"
import { sanctionsOracleAbi } from "@/abi/sanctionsOracleAbi"
import { getContractAddresses } from "@/config/contracts"
import { activeChain } from "@/config/chains"

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const SANCTIONS_API_TIMEOUT_MS = 5_000

const { sanctionsOracle: defaultSanctionsOracle } = getContractAddresses(activeChain.id)
const customOracleEnv = (
  (import.meta.env.VITE_SANCTIONS_ORACLE_ADDRESS as string | undefined) || ""
).trim()
const sanctionsOracle: Address | undefined =
  customOracleEnv && EVM_ADDRESS_RE.test(customOracleEnv)
    ? (customOracleEnv as Address)
    : defaultSanctionsOracle

// Distinct from VITE_SANCTIONS_API_URL (which useSanctionsCheck uses for IP-level screening).
const walletSanctionsApiUrl = (
  (import.meta.env.VITE_WALLET_SANCTIONS_API_URL as string | undefined) || ""
).trim()

/**
 * Checks an address against an HTTPS wallet sanctions API (`GET <base>/v1/check/<address>?only=sanctions`).
 * Fails closed (throws) on non-HTTPS URLs, embedded credentials, non-2xx responses,
 * timeouts, incomplete coverage, or unrecognized statuses.
 */
export async function fetchWalletSanctionsStatus(
  address: string,
  apiUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  let base: URL
  try {
    base = new URL(apiUrl.trim())
  } catch {
    throw new Error("Invalid VITE_WALLET_SANCTIONS_API_URL")
  }
  if (base.protocol !== "https:" || base.username || base.password) {
    throw new Error("VITE_WALLET_SANCTIONS_API_URL must use https without embedded credentials")
  }
  const basePath = base.pathname.replace(/\/+$/, "")
  const endpoint = new URL(base.origin)
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`
  endpoint.searchParams.set("only", "sanctions")

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS)
  try {
    const res = await fetch(endpoint.toString(), {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`Sanctions API HTTP ${res.status}`)
    const data = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown }
    }
    if (data?.sanctions?.complete !== true) {
      throw new Error("Sanctions API returned incomplete coverage")
    }
    const status = data.sanctions.status
    if (status === "SANCTIONED") return true
    if (status === "NONE" || status === "UNSANCTIONED") return false
    throw new Error("Sanctions API returned unrecognized status")
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Screens the connected wallet for sanctions.
 *
 * Note: Chainalysis stopped updating its public on-chain sanctions oracle in
 * March 2026. Set `VITE_WALLET_SANCTIONS_API_URL` to use an HTTPS wallet
 * sanctions API instead (separate from IP-level `VITE_SANCTIONS_API_URL`), or
 * `VITE_SANCTIONS_ORACLE_ADDRESS` to point at another maintained
 * `isSanctioned(address)` contract.
 */
export function useWalletSanctionsCheck() {
  const { address } = useAccount()
  const useApi = !!walletSanctionsApiUrl

  const [apiState, setApiState] = useState<{
    address?: string
    sanctioned?: boolean
  }>({})

  useEffect(() => {
    if (!useApi || !address) return
    const controller = new AbortController()

    fetchWalletSanctionsStatus(address, walletSanctionsApiUrl, controller.signal)
      .then((sanctioned) => {
        if (!controller.signal.aborted) {
          setApiState({ address, sanctioned })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          // Fail closed when the API cannot return a complete answer.
          setApiState({ address, sanctioned: undefined })
        }
      })

    return () => controller.abort()
  }, [useApi, address])

  const { data: isSanctioned, isLoading } = useReadContract({
    address: sanctionsOracle,
    abi: sanctionsOracleAbi,
    functionName: "isSanctioned",
    args: address ? [address] : undefined,
    query: {
      enabled: !useApi && !!address && !!sanctionsOracle,
      staleTime: 60_000,
    },
  })

  if (!address) {
    return { allowed: true, isLoading: false }
  }

  if (useApi) {
    const isPending = apiState.address !== address
    return {
      allowed: !isPending && apiState.sanctioned === false,
      isLoading: isPending,
    }
  }

  // No oracle on this chain → allow
  if (!sanctionsOracle) {
    return { allowed: true, isLoading: false }
  }

  // Fail-closed: only allow when oracle explicitly returns false
  return {
    allowed: isSanctioned === false,
    isLoading,
  }
}
