import Foundation

struct AccountSnapshot: Codable, Equatable {
    let accountID: String
    let email: String
    let plan: String
    let memberUntil: Date?
    let membershipVerifiedAt: Date?
    let todayUsed: Int
    let todayLimit: Int?
    let todayRemaining: Int?
    let serverDay: String

    enum CodingKeys: String, CodingKey {
        case accountID = "account_id", email, plan, memberUntil = "member_until",
             membershipVerifiedAt = "membership_verified_at", todayUsed = "today_used",
             todayLimit = "today_limit", todayRemaining = "today_remaining", serverDay = "server_day"
    }

    init(accountID: String, email: String, plan: String, memberUntil: Date?, membershipVerifiedAt: Date?,
         todayUsed: Int, todayLimit: Int?, todayRemaining: Int?, serverDay: String) {
        self.accountID = accountID
        self.email = email
        self.plan = plan
        self.memberUntil = memberUntil
        self.membershipVerifiedAt = membershipVerifiedAt
        self.todayUsed = todayUsed
        self.todayLimit = todayLimit
        self.todayRemaining = todayRemaining
        self.serverDay = serverDay
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        accountID = try container.decode(String.self, forKey: .accountID)
        email = try container.decode(String.self, forKey: .email)
        plan = try container.decode(String.self, forKey: .plan)
        memberUntil = Self.decodeDate(container, forKey: .memberUntil)
        membershipVerifiedAt = Self.decodeDate(container, forKey: .membershipVerifiedAt)
        todayUsed = try container.decodeIfPresent(Int.self, forKey: .todayUsed) ?? 0
        todayLimit = try container.decodeIfPresent(Int.self, forKey: .todayLimit)
        todayRemaining = try container.decodeIfPresent(Int.self, forKey: .todayRemaining)
        serverDay = try container.decodeIfPresent(String.self, forKey: .serverDay) ?? ""
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(accountID, forKey: .accountID)
        try container.encode(email, forKey: .email)
        try container.encode(plan, forKey: .plan)
        try Self.encodeDate(memberUntil, into: &container, forKey: .memberUntil, asISO8601: true)
        try Self.encodeDate(membershipVerifiedAt, into: &container, forKey: .membershipVerifiedAt, asISO8601: false)
        try container.encode(todayUsed, forKey: .todayUsed)
        try container.encodeIfPresent(todayLimit, forKey: .todayLimit)
        try container.encodeIfPresent(todayRemaining, forKey: .todayRemaining)
        try container.encode(serverDay, forKey: .serverDay)
    }

    private static func decodeDate(_ container: KeyedDecodingContainer<CodingKeys>, forKey key: CodingKeys) -> Date? {
        if let string = try? container.decode(String.self, forKey: key) {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return formatter.date(from: string) ?? ISO8601DateFormatter().date(from: string)
        }
        if let timestamp = try? container.decode(Double.self, forKey: key) {
            return Date(timeIntervalSince1970: timestamp)
        }
        return nil
    }

    private static func encodeDate(_ date: Date?, into container: inout KeyedEncodingContainer<CodingKeys>,
                                   forKey key: CodingKeys, asISO8601: Bool) throws {
        guard let date else {
            try container.encodeNil(forKey: key)
            return
        }
        if asISO8601 {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            try container.encode(formatter.string(from: date), forKey: key)
        } else {
            try container.encode(date.timeIntervalSince1970, forKey: key)
        }
    }

    var isMember: Bool { plan == "member" }
}

struct AccountSession: Codable, Equatable {
    let token: String
    let expiresAt: Date
    let account: AccountSnapshot
}

enum Membership {
    enum Feature { case cropSection }
    static let offlineGrace: TimeInterval = 7 * 24 * 60 * 60
    static let planKey = "account.plan"
    static let memberUntilKey = "account.memberUntil"
    static let verifiedAtKey = "account.membershipVerifiedAt"

    #if DEBUG
    private static var testingSnapshot: AccountSnapshot?

    static func setTestingSnapshot(_ snapshot: AccountSnapshot?) {
        testingSnapshot = snapshot
    }
    #endif

    /// The server's last successful account response is mirrored as non-secret
    /// metadata. The session token itself lives only in Keychain.
    static func updateMirror(_ account: AccountSnapshot, defaults: UserDefaults = .standard) {
        defaults.set(account.plan, forKey: planKey)
        if let memberUntil = account.memberUntil {
            defaults.set(memberUntil.timeIntervalSince1970, forKey: memberUntilKey)
        } else {
            defaults.removeObject(forKey: memberUntilKey)
        }
        if let verifiedAt = account.membershipVerifiedAt {
            defaults.set(verifiedAt.timeIntervalSince1970, forKey: verifiedAtKey)
        } else {
            defaults.removeObject(forKey: verifiedAtKey)
        }
        defaults.set(account.todayUsed, forKey: "account.todayUsed")
        if let limit = account.todayLimit { defaults.set(limit, forKey: "account.todayLimit") }
        else { defaults.removeObject(forKey: "account.todayLimit") }
        if let remaining = account.todayRemaining { defaults.set(remaining, forKey: "account.todayRemaining") }
        else { defaults.removeObject(forKey: "account.todayRemaining") }
        defaults.set(account.serverDay, forKey: "account.serverDay")
    }

    static func clearMirror(defaults: UserDefaults = .standard) {
        for key in [planKey, memberUntilKey, verifiedAtKey, "account.todayUsed", "account.todayLimit", "account.todayRemaining", "account.serverDay"] {
            defaults.removeObject(forKey: key)
        }
    }

    static func allows(_ feature: Feature, defaults: UserDefaults = .standard,
                       account: AccountSnapshot? = nil,
                       environment: [String: String] = ProcessInfo.processInfo.environment,
                       now: Date = Date()) -> Bool {
        switch feature {
        case .cropSection:
            #if DEBUG
            if let override = environment["LSP_MEMBERSHIP_ACTIVE"] {
                return ["1", "true", "yes", "on"].contains(override.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
            }
            #endif
            #if DEBUG
            return allowsSnapshot(account ?? testingSnapshot, now: now)
            #else
            return allowsSnapshot(account, now: now)
            #endif
        }
    }

    static func isActiveMember(_ snapshot: AccountSnapshot?, now: Date = Date()) -> Bool {
        guard let snapshot, snapshot.isMember, let until = snapshot.memberUntil else { return false }
        return until > now
    }

    static func allowsSnapshot(_ snapshot: AccountSnapshot?, now: Date = Date()) -> Bool {
        guard let snapshot, snapshot.isMember else { return false }
        if let until = snapshot.memberUntil, until > now { return true }
        if let verified = snapshot.membershipVerifiedAt, now < verified.addingTimeInterval(offlineGrace) { return true }
        return false
    }

    struct Required: LocalizedError {
        var errorDescription: String? { L("截一段是会员功能", "Crop Section is a member feature") }
    }
}
