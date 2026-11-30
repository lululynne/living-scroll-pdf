import Foundation

struct PlatformMembership: Codable, Equatable {
    let plan: String
    let memberUntil: Date?
    let source: String?
    let willRenew: Bool?

    enum CodingKeys: String, CodingKey {
        case plan, memberUntil = "member_until", source, willRenew = "will_renew"
    }

    init(plan: String, memberUntil: Date?, source: String?, willRenew: Bool?) {
        self.plan = plan
        self.memberUntil = memberUntil
        self.source = source
        self.willRenew = willRenew
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        plan = try container.decode(String.self, forKey: .plan)
        memberUntil = decodeMembershipDate(container, forKey: .memberUntil)
        source = try container.decodeIfPresent(String.self, forKey: .source)
        willRenew = try container.decodeIfPresent(Bool.self, forKey: .willRenew)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(plan, forKey: .plan)
        try encodeMembershipDate(memberUntil, into: &container, forKey: .memberUntil, asISO8601: true)
        if let source { try container.encode(source, forKey: .source) } else { try container.encodeNil(forKey: .source) }
        if let willRenew { try container.encode(willRenew, forKey: .willRenew) } else { try container.encodeNil(forKey: .willRenew) }
    }
}

struct AccountPlatforms: Codable, Equatable {
    let desktop: PlatformMembership
    let ios: PlatformMembership

    static func synthesized(plan: String, memberUntil: Date?) -> AccountPlatforms {
        AccountPlatforms(
            desktop: PlatformMembership(plan: plan, memberUntil: memberUntil, source: nil, willRenew: nil),
            ios: PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil))
    }
}

enum AccountStatusCopy {
    static func lines(for snapshot: AccountSnapshot, now: Date = Date(), freeCapturesRemaining: Int? = nil) -> (desktop: String, ios: String) {
        (desktop: desktopLine(snapshot, now: now, freeCapturesRemaining: freeCapturesRemaining),
         ios: phoneLine(snapshot.platforms.ios, now: now))
    }

    /// Menu and the account window both read this. Free desktop users keep the
    /// remaining daily captures visible; an active desktop membership does not.
    /// The menu passes a ledger projection so a new Shanghai day does not keep
    /// showing yesterday's snapshot count. The account window leaves it nil.
    private static func desktopLine(_ snapshot: AccountSnapshot, now: Date, freeCapturesRemaining: Int?) -> String {
        switch Membership.desktopAccess(snapshot, now: now) {
        case .member(let until):
            let day = shanghaiDay(until)
            return L("电脑版：会员（到 \(day)）", "Mac: Member (until \(day))")
        case .offlineGrace:
            return L("电脑版：会员（离线核对中）", "Mac: Member (offline check)")
        case .free:
            let remaining = max(0, freeCapturesRemaining ?? desktopRemaining(snapshot))
            return L("电脑版：免费 · 今天还剩 \(remaining) 次", "Mac: Free · \(remaining) left today")
        }
    }

    private static func desktopRemaining(_ snapshot: AccountSnapshot) -> Int {
        if let remaining = snapshot.todayRemaining { return max(0, remaining) }
        let limit = snapshot.todayLimit ?? LocalUsageLedger.dailyLimit
        return max(0, limit - max(0, snapshot.todayUsed))
    }

    private static func phoneLine(_ membership: PlatformMembership, now: Date) -> String {
        if membership.plan == "member", let until = membership.memberUntil, until > now {
            return L("手机版：会员", "iPhone: Member")
        }
        return L("手机版：普通", "iPhone: Standard")
    }

    private static func shanghaiDay(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}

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
    let platforms: AccountPlatforms

    enum CodingKeys: String, CodingKey {
        case accountID = "account_id", email, plan, memberUntil = "member_until",
             membershipVerifiedAt = "membership_verified_at", todayUsed = "today_used",
             todayLimit = "today_limit", todayRemaining = "today_remaining", serverDay = "server_day",
             platforms
    }

    init(accountID: String, email: String, plan: String, memberUntil: Date?, membershipVerifiedAt: Date?,
         todayUsed: Int, todayLimit: Int?, todayRemaining: Int?, serverDay: String,
         platforms: AccountPlatforms? = nil) {
        self.accountID = accountID
        self.email = email
        self.plan = plan
        self.memberUntil = memberUntil
        self.membershipVerifiedAt = membershipVerifiedAt
        self.todayUsed = todayUsed
        self.todayLimit = todayLimit
        self.todayRemaining = todayRemaining
        self.serverDay = serverDay
        self.platforms = platforms ?? AccountPlatforms.synthesized(plan: plan, memberUntil: memberUntil)
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        accountID = try container.decode(String.self, forKey: .accountID)
        email = try container.decode(String.self, forKey: .email)
        plan = try container.decode(String.self, forKey: .plan)
        memberUntil = decodeMembershipDate(container, forKey: .memberUntil)
        membershipVerifiedAt = decodeMembershipDate(container, forKey: .membershipVerifiedAt)
        todayUsed = try container.decodeIfPresent(Int.self, forKey: .todayUsed) ?? 0
        todayLimit = try container.decodeIfPresent(Int.self, forKey: .todayLimit)
        todayRemaining = try container.decodeIfPresent(Int.self, forKey: .todayRemaining)
        serverDay = try container.decodeIfPresent(String.self, forKey: .serverDay) ?? ""
        platforms = try container.decodeIfPresent(AccountPlatforms.self, forKey: .platforms)
            ?? AccountPlatforms.synthesized(plan: plan, memberUntil: memberUntil)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(accountID, forKey: .accountID)
        try container.encode(email, forKey: .email)
        try container.encode(plan, forKey: .plan)
        try encodeMembershipDate(memberUntil, into: &container, forKey: .memberUntil, asISO8601: true)
        try encodeMembershipDate(membershipVerifiedAt, into: &container, forKey: .membershipVerifiedAt, asISO8601: false)
        try container.encode(todayUsed, forKey: .todayUsed)
        try container.encodeIfPresent(todayLimit, forKey: .todayLimit)
        try container.encodeIfPresent(todayRemaining, forKey: .todayRemaining)
        try container.encode(serverDay, forKey: .serverDay)
        try container.encode(platforms, forKey: .platforms)
    }

    /// Desktop membership only. A phone subscription never makes this true.
    var isMember: Bool { platforms.desktop.plan == "member" }
}

fileprivate func decodeMembershipDate<K: CodingKey>(_ container: KeyedDecodingContainer<K>, forKey key: K) -> Date? {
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

fileprivate func encodeMembershipDate<K: CodingKey>(_ date: Date?, into container: inout KeyedEncodingContainer<K>,
                                                    forKey key: K, asISO8601: Bool) throws {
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
        let desktop = account.platforms.desktop
        defaults.set(desktop.plan, forKey: planKey)
        if let memberUntil = desktop.memberUntil {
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

    enum DesktopAccess: Equatable {
        case member(until: Date)
        case offlineGrace
        case free
    }

    /// Account-line copy and feature gating share this decision. A desktop
    /// membership whose paid period has ended still counts for seven days
    /// after the last successful server check.
    static func desktopAccess(_ snapshot: AccountSnapshot?, now: Date = Date()) -> DesktopAccess {
        guard let desktop = snapshot?.platforms.desktop, desktop.plan == "member" else { return .free }
        if let until = desktop.memberUntil, until > now { return .member(until: until) }
        if let verified = snapshot?.membershipVerifiedAt, now < verified.addingTimeInterval(offlineGrace) {
            return .offlineGrace
        }
        return .free
    }

    static func isActiveMember(_ snapshot: AccountSnapshot?, now: Date = Date()) -> Bool {
        guard let desktop = snapshot?.platforms.desktop, desktop.plan == "member", let until = desktop.memberUntil else { return false }
        return until > now
    }

    static func allowsSnapshot(_ snapshot: AccountSnapshot?, now: Date = Date()) -> Bool {
        switch desktopAccess(snapshot, now: now) {
        case .member, .offlineGrace: return true
        case .free: return false
        }
    }

    struct Required: LocalizedError {
        var errorDescription: String? { L("截一段是会员功能", "Crop Section is a member feature") }
    }
}
