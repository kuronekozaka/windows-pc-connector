import { BridgeError } from "./edgeBridge.js";

// 読み取りも操作も同じ形式で原因を返し、未実行・結果不明を成功と混同しない。
export function toolFailure(error: unknown) {
  const payload = error instanceof BridgeError
    ? { error: error.code, message: error.message, details: error.details }
    : { error: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) };
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}
