export interface McpPolicyRule {
  serverName: string;
  isApproved: boolean;
  allowedTools: string[];
  requiresHitl: boolean;
}

export interface A2aPeerPolicyRule {
  targetName: string;
  isApproved: boolean;
  allowedSkills: string[];
  maxHopDepth: number;
  allowPiiSharing?: boolean;
}

export interface PolicyEvaluationResult {
  allowed: boolean;
  reason: string | null;
}

export function evaluateMcpCall(
  policy: McpPolicyRule | null | undefined,
  serverName: string,
  toolName: string,
  humanApproved = false,
): PolicyEvaluationResult {
  if (!policy) {
    return {
      allowed: false,
      reason: `Unregistered MCP server "${serverName}" invoked tool "${toolName}".`,
    };
  }
  if (!policy.isApproved) {
    return {
      allowed: false,
      reason: `MCP server "${serverName}" is marked unapproved/revoked for tool "${toolName}".`,
    };
  }
  if (policy.allowedTools.length === 0) {
    return {
      allowed: false,
      reason: `MCP server "${serverName}" has an empty allowedTools list; no tools are permitted.`,
    };
  }
  if (!policy.allowedTools.includes(toolName)) {
    return {
      allowed: false,
      reason: `Tool "${toolName}" is not in the approved scope for MCP server "${serverName}" (allowed: ${policy.allowedTools.join(", ")}).`,
    };
  }
  if (policy.requiresHitl && !humanApproved) {
    return {
      allowed: false,
      reason: `MCP server "${serverName}" requires human-in-the-loop (HITL) approval for tool "${toolName}".`,
    };
  }
  return { allowed: true, reason: null };
}

export function evaluateA2aCall(
  link: A2aPeerPolicyRule | null | undefined,
  targetName: string,
  skill: string,
  hopDepth: number,
  containsPii = false,
): PolicyEvaluationResult {
  if (!link) {
    return {
      allowed: false,
      reason: `Unregistered A2A peer "${targetName}" invoked for skill "${skill}".`,
    };
  }
  if (!link.isApproved) {
    return {
      allowed: false,
      reason: `A2A peer link to "${targetName}" is marked unapproved/revoked.`,
    };
  }
  if (hopDepth > link.maxHopDepth) {
    return {
      allowed: false,
      reason: `A2A delegation hopDepth ${hopDepth} exceeded maxHopDepth ${link.maxHopDepth} for peer "${targetName}".`,
    };
  }
  if (link.allowedSkills.length === 0) {
    return {
      allowed: false,
      reason: `A2A peer "${targetName}" has an empty allowedSkills list; no skills are permitted.`,
    };
  }
  if (!link.allowedSkills.includes(skill)) {
    return {
      allowed: false,
      reason: `Skill "${skill}" is not permitted for A2A peer "${targetName}" (allowed: ${link.allowedSkills.join(", ")}).`,
    };
  }
  if (containsPii && !link.allowPiiSharing) {
    return {
      allowed: false,
      reason: `A2A peer "${targetName}" does not permit PII sharing for skill "${skill}".`,
    };
  }
  return { allowed: true, reason: null };
}
