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
                       environment: [String: String] = ProcessInfo.processInfo.environment,
                       now: Date = Date()) -> Bool {
        switch feature {
        case .cropSection:
            #if DEBUG
            if let override = environment["LSP_MEMBERSHIP_ACTIVE"] {
                return ["1", "true", "yes", "on"].contains(override.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
            }
            #endif
            guard defaults.string(forKey: planKey) == "member" else { return false }
            if let until = defaults.object(forKey: memberUntilKey) as? Double,
               now.timeIntervalSince1970 < until { return true }
            if let verified = defaults.object(forKey: verifiedAtKey) as? Double,
               now.timeIntervalSince1970 < verified + offlineGrace { return true }
            return false
        }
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
