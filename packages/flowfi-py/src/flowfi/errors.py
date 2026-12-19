from __future__ import annotations


class FlowFiError(Exception):
    """Base exception for all FlowFi SDK errors."""


class FlowFiContractError(FlowFiError):
    """Raised when a contract call fails.

    Attributes:
        code: The numeric StreamError code from the contract.
        message: Human-readable error description.
    """

    def __init__(self, code: int, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(f"StreamError {code}: {message}")


class FlowFiConfigError(FlowFiError):
    """Raised when the SDK is misconfigured."""


class FlowFiSimulationError(FlowFiError):
    """Raised when a transaction simulation fails."""


class FlowFiNetworkError(FlowFiError):
    """Raised when RPC or network communication fails."""


class FlowFiRateLimitExceeded(FlowFiError):
    """Raised when the RPC rate limit is hit."""


class FlowFiPollRetryExhausted(FlowFiError):
    """Raised when the transaction poll retry budget is exhausted."""


# Synchronized with contracts/stream_contract/src/errors.rs (StreamError 1..50).
KNOWN_CONTRACT_ERRORS: dict[int, str] = {
    1: "InvalidAmount",
    2: "StreamNotFound",
    3: "Unauthorized",
    4: "StreamInactive",
    5: "AlreadyInitialized",
    6: "NotAdmin",
    7: "InvalidFeeRate",
    8: "NotInitialized",
    9: "InvalidDuration",
    10: "InvalidTokenAddress",
    11: "InvalidRate",
    12: "StreamPaused",
    13: "StreamNotPaused",
    14: "StreamAlreadyPaused",
    15: "ProtocolPaused",
    16: "EmptyVestingSchedule",
    17: "TooManyVestingSteps",
    18: "NonMonotonicVestingSteps",
    19: "InvalidVestingStepAmount",
    20: "VestingStepTotalMismatch",
    21: "VestingStepBeforeStart",
    22: "InvalidCliffParameters",
    23: "BatchTooLarge",
    24: "NotGuardian",
    25: "UnsupportedMigration",
    26: "StateVersionTooNew",
    27: "TopUpUnsupported",
    28: "RateModificationUnsupported",
    29: "InvalidNewRate",
    30: "DisputeNotSupported",
    31: "NoActiveDispute",
    32: "NotArbiter",
    33: "AllowanceLocked",
    34: "ArithmeticOverflow",
    35: "StreamNotActive",
    36: "StreamStillActive",
    37: "InvalidMilestone",
    38: "OraclePriceUnavailable",
    39: "OraclePriceStale",
    40: "ConditionNotMet",
    41: "MilestoneAlreadyUnlocked",
    42: "InvalidAttestation",
    43: "MilestoneCallerUnauthorized",
    44: "TooManyMilestones",
    45: "FeeExceedsMaximum",
    46: "InvalidFeeSplit",
    47: "DeadlineExpired",
    48: "InsufficientOutput",
    49: "PositionNotFound",
    50: "ArbiterLocked",
}
