import { callGoogleMcp, googleMcpContinuation } from "./google-mcp-transport.js";
import { driveFileId, driveFolderMime, readDriveMcpResult } from "./drive-limited-folder.js";
import { driveWriteScope } from "./drive-writer.js";

const endpoint = "https://drivemcp.googleapis.com/mcp/v1";
const invalid = () => new Error("Google Drive did not return usable authorization or MCP verification.");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
export const callDriveMcp = options => callGoogleMcp({ ...options, endpoint });

export function createDriveMcpTransport({ fetcher, readGrant }) {
  let proof;
  let started = false;
  let pending;
  let newFolderId;

  function current({ bindingId, actor, subject, parentId, signal }) {
    if (signal?.aborted) throw invalid();
    const grant = readGrant(bindingId);
    if (grant?.bindingId !== bindingId || grant.actor !== actor || grant.subject !== subject || grant.parentId !== parentId ||
        grant.scope !== driveWriteScope || grant.standardTier !== true || grant.consumerAccount !== true ||
        grant.parentAccess !== "user-selected" || !driveFileId(parentId) ||
        !matches(/^[A-Za-z0-9._~+/=-]{16,4096}$/, grant.token) || !matches(/^[A-Za-z0-9_-]{16,128}$/, grant.credentialVersion)) throw invalid();
    return { ...grant };
  }

  const sameGrant = (a, b) => Object.keys(a).every(key => a[key] === b[key]);

  async function verify(context) {
    proof = undefined;
    const grant = current(context);
    proof = grant;
    const { bindingId, actor, subject, parentId, scope, standardTier, consumerAccount, parentAccess, credentialVersion } = grant;
    return { bindingId, actor, subject, parentId, scope, standardTier, consumerAccount, parentAccess, credentialVersion };
  }

  async function call(context) {
    const grant = current(context);
    const { params, credentialVersion, signal } = context;
    const { name, arguments: args } = params ?? {};
    if (!proof || !sameGrant(proof, grant) || credentialVersion !== grant.credentialVersion || !object(args)) throw invalid();
    const followUp = googleMcpContinuation(params);
    const { requestState } = followUp;
    let argumentsJson;
    switch (name) {
      case "get_file_metadata":
        if (requestState !== undefined || Object.keys(args).length !== 2 || args.excludeContentSnippets !== true ||
            (args.fileId !== grant.parentId && (!newFolderId || args.fileId !== newFolderId))) throw invalid();
        break;
      case "get_file_permissions":
        if (requestState !== undefined || Object.keys(args).length !== 1 || !newFolderId || args.fileId !== newFolderId) throw invalid();
        break;
      case "create_file":
        if (Object.keys(args).length !== 4 || args.parentId !== grant.parentId || args.contentMimeType !== driveFolderMime ||
            args.inheritedPermissionsDisabled !== true || typeof args.title !== "string") throw invalid();
        argumentsJson = JSON.stringify(args);
        if (started ? !pending || pending.requestState !== requestState || pending.argumentsJson !== argumentsJson : requestState !== undefined) throw invalid();
        started = true;
        proof = undefined;
        pending = undefined;
        break;
      default: throw invalid();
    }
    const result = await callDriveMcp({ fetcher, token: grant.token, signal, params: { name, arguments: args, ...followUp } });
    if (!sameGrant(grant, current(context))) throw invalid();
    if (name === "create_file" && result.isError !== true) {
      if (requestState === undefined && result.resultType === "input_required" &&
          typeof result.requestState === "string" && result.requestState.length > 0 && result.requestState.length <= 8192) {
        pending = { requestState: result.requestState, argumentsJson };
      } else if (result.resultType === "complete") {
        const file = readDriveMcpResult(result, "drive_folder_unknown");
        if (driveFileId(file.id) && file.id !== grant.parentId) newFolderId = file.id;
      }
    }
    return result;
  }

  return { verify, call };
}
