import Foundation
import Security

enum AccountAPIConfiguration {
    static let defaultBaseURL = URL(string: "https://api.scroll.mymomentsmaker.com")!

    static var baseURL: URL {
        #if DEBUG
        if let raw = ProcessInfo.processInfo.environment["LSP_ACCOUNT_API_URL"], let url = URL(string: raw), url.scheme != nil {
            return url
        }
        #endif
        return defaultBaseURL
    }
}

enum AccountAPIError: LocalizedError, Equatable {
    case invalidResponse
    case requestFailed(String)
    case unauthorized
    case dailyLimit
    case checkoutUnavailable
    case subscriptionUnavailable
    case invalidCode

    var errorDescription: String? {
        switch self {
        case .invalidResponse: return L("服务器返回的数据看不懂，请稍后再试。", "The server returned an invalid response. Try again later.")
        case .requestFailed(let code): return Self.message(for: code)
        case .unauthorized: return L("登录已过期，请重新登录。", "Your login expired. Please sign in again.")
        case .dailyLimit: return L("今天的 5 次用完了，明天 0 点恢复，或升级会员无限次", "Today's 5 captures are used. They reset at midnight, or upgrade for unlimited captures.")
        case .checkoutUnavailable: return L("会员结账暂时不可用，请稍后再试。", "Membership checkout is temporarily unavailable. Try again later.")
        case .subscriptionUnavailable: return L("暂时拿不到订阅管理页面，请稍后再试。", "The subscription page is temporarily unavailable. Try again later.")
        case .invalidCode: return L("验证码不对或已过期，请重新获取。", "That code is invalid or expired. Request a new one.")
        }
    }

    private static func message(for code: String) -> String {
        switch code {
        case "invalid_email": return L("请输入有效邮箱。", "Enter a valid email address.")
        case "rate_limited": return L("请求太频繁，请稍后再试。", "Too many requests. Try again later.")
        case "email_unavailable": return L("验证码暂时发不出去，请稍后再试。", "The verification email could not be sent. Try again later.")
        case "code_expired": return L("验证码已过期，请重新获取。", "That code has expired. Request a new one.")
        case "code_attempts_exceeded": return L("验证码尝试次数用完了，请重新获取。", "Too many attempts. Request a new code.")
        case "invalid_code": return L("验证码不对或已过期，请重新获取。", "That code is invalid or expired. Request a new one.")
        case "subscription_not_found": return L("还没有可管理的订阅。", "There is no subscription to manage yet.")
        case "subscription_cancel_failed": return L("订阅暂时没能取消，账户没有删除。", "The subscription could not be canceled, so the account was not deleted.")
        case "billing_unavailable", "checkout_unavailable": return L("会员服务暂时不可用，请稍后再试。", "Membership billing is temporarily unavailable. Try again later.")
        case "server_error": return L("服务器暂时出错，请稍后再试。", "The server encountered an error. Try again later.")
        case "offline": return L("网络暂时不通，已先按本机记录处理。", "The network is unavailable. This was recorded locally for now.")
        default: return L("操作没完成，请稍后再试。", "The operation could not be completed. Try again later.")
        }
    }
}

struct CheckoutInfo: Codable, Equatable {
    let ticket: String
    let priceID: String
    let plan: String
    let checkoutURL: URL
    let expiresAt: Date

    enum CodingKeys: String, CodingKey { case ticket, priceID = "price_id", plan, checkoutURL = "checkout_url", expiresAt = "expires_at" }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ticket = try container.decode(String.self, forKey: .ticket)
        priceID = try container.decode(String.self, forKey: .priceID)
        plan = try container.decode(String.self, forKey: .plan)
        checkoutURL = try container.decode(URL.self, forKey: .checkoutURL)
        expiresAt = Date(timeIntervalSince1970: try container.decode(Double.self, forKey: .expiresAt))
    }
}

struct AccountAPI {
    typealias Executor = (URLRequest) async throws -> (Data, HTTPURLResponse)

    let baseURL: URL
    private let execute: Executor

    init(baseURL: URL = AccountAPIConfiguration.baseURL, execute: Executor? = nil) {
        self.baseURL = baseURL
        self.execute = execute ?? { request in
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw AccountAPIError.invalidResponse }
            return (data, http)
        }
    }

    func requestCode(email: String) async throws {
        _ = try await send(path: "/auth/request-code", method: "POST", body: ["email": email], token: nil, response: EmptyResponse.self)
    }

    func verify(email: String, code: String) async throws -> AccountSession {
        let response: VerifyResponse
        do {
            response = try await send(path: "/auth/verify", method: "POST", body: ["email": email, "code": code], token: nil, response: VerifyResponse.self)
        } catch AccountAPIError.requestFailed(let message) where message == "invalid_code" {
            throw AccountAPIError.invalidCode
        }
        return AccountSession(token: response.sessionToken, expiresAt: Date(timeIntervalSince1970: response.expiresAt), account: response.account)
    }

    func me(token: String) async throws -> AccountSnapshot {
        try await send(path: "/me", method: "GET", body: nil, token: token, response: AccountSnapshot.self)
    }

    func logout(token: String) async throws {
        _ = try await send(path: "/auth/logout", method: "POST", body: nil, token: token, response: EmptyResponse.self)
    }

    func consume(token: String, captureID: String) async throws -> UsageResponse {
        let response: UsageResponse
        do {
            response = try await send(path: "/usage/consume", method: "POST", body: ["capture_id": captureID], token: token, response: UsageResponse.self)
        } catch AccountAPIError.requestFailed(let message) where message == "daily_limit_reached" {
            throw AccountAPIError.dailyLimit
        }
        return response
    }

    func reconcile(token: String, events: [OfflineCaptureEvent]) async throws -> UsageResponse {
        let data = try JSONEncoder().encode(ReconcileRequest(events: events))
        let response: UsageResponse = try await send(path: "/usage/reconcile", method: "POST", body: data, token: token, response: UsageResponse.self)
        return response
    }

    func checkout(token: String, plan: String) async throws -> CheckoutInfo {
        do {
            return try await send(path: "/billing/checkout", method: "POST", body: ["plan": plan], token: token, response: CheckoutInfo.self)
        } catch AccountAPIError.requestFailed(let message) where message == "checkout_unavailable" {
            throw AccountAPIError.checkoutUnavailable
        }
    }

    func portal(token: String) async throws -> URL {
        let response: PortalResponse
        do {
            response = try await send(path: "/billing/portal", method: "GET", body: nil, token: token, response: PortalResponse.self)
        } catch AccountAPIError.requestFailed {
            throw AccountAPIError.subscriptionUnavailable
        }
        return response.url
    }

    func deleteAccount(token: String) async throws {
        _ = try await send(path: "/account", method: "DELETE", body: nil, token: token, response: EmptyResponse.self)
    }

    private func send<T: Decodable>(path: String, method: String, body: Any?, token: String?, response: T.Type) async throws -> T {
        var request = URLRequest(url: baseURL.appendingPathComponent(path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            if let data = body as? Data { request.httpBody = data }
            else { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        }
        let data: Data
        let http: HTTPURLResponse
        do {
            (data, http) = try await execute(request)
        } catch let error as AccountAPIError {
            throw error
        } catch {
            throw AccountAPIError.requestFailed("offline")
        }
        guard (200..<300).contains(http.statusCode) else {
            let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            if http.statusCode == 401 { throw AccountAPIError.unauthorized }
            throw AccountAPIError.requestFailed(code ?? L("操作没完成，请稍后再试。", "The operation could not be completed. Try again later."))
        }
        do { return try JSONDecoder().decode(response, from: data) }
        catch { throw AccountAPIError.invalidResponse }
    }
}

private struct EmptyResponse: Decodable {}

private struct VerifyResponse: Decodable {
    let sessionToken: String
    let expiresAt: Double
    let account: AccountSnapshot

    enum CodingKeys: String, CodingKey { case sessionToken = "session_token", expiresAt = "expires_at", me }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionToken = try container.decode(String.self, forKey: .sessionToken)
        expiresAt = try container.decode(Double.self, forKey: .expiresAt)
        account = try container.decode(AccountSnapshot.self, forKey: .me)
    }
}

struct UsageResponse: Decodable {
    let account: AccountSnapshot
    let acknowledgedCaptureIDs: Set<String>
    enum CodingKeys: String, CodingKey {
        case me
        case acknowledgedCaptureIDs = "acknowledged_capture_ids"
    }
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        account = try container.decode(AccountSnapshot.self, forKey: .me)
        acknowledgedCaptureIDs = Set(try container.decodeIfPresent([String].self, forKey: .acknowledgedCaptureIDs) ?? [])
    }
}

private struct ReconcileRequest: Encodable { let events: [OfflineCaptureEvent] }

private struct PortalResponse: Decodable { let url: URL }

protocol AccountSessionStore {
    func load() -> AccountSession?
    func save(_ session: AccountSession)
    func remove()
}

final class MemorySessionStore: AccountSessionStore {
    private(set) var session: AccountSession?
    func load() -> AccountSession? { session }
    func save(_ session: AccountSession) { self.session = session }
    func remove() { session = nil }
}

final class KeychainSessionStore: AccountSessionStore {
    private let service: String
    private let account: String

    init(service: String = "com.mymomentsmaker.LivingScrollPDF", account: String = "account-session") {
        self.service = service
        self.account = account
    }

    func load() -> AccountSession? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account,
                                    kSecReturnData as String: true,
                                    kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(AccountSession.self, from: data)
    }

    func save(_ session: AccountSession) {
        guard let data = try? JSONEncoder().encode(session) else { return }
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        SecItemAdd(attributes as CFDictionary, nil)
    }

    func remove() {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account]
        SecItemDelete(query as CFDictionary)
    }
}

struct OfflineCaptureEvent: Codable, Equatable {
    let captureID: String
    let at: Date
    enum CodingKeys: String, CodingKey { case captureID = "capture_id", at }

    init(captureID: String, at: Date) {
        self.captureID = captureID
        self.at = at
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        captureID = try container.decode(String.self, forKey: .captureID)
        if let string = try? container.decode(String.self, forKey: .at),
           let date = Self.date(from: string) {
            at = date
        } else if let timestamp = try? container.decode(Double.self, forKey: .at) {
            at = Date(timeIntervalSince1970: timestamp)
        } else if let timestamp = try? container.decode(Int.self, forKey: .at) {
            at = Date(timeIntervalSince1970: Double(timestamp))
        } else {
            throw DecodingError.dataCorruptedError(forKey: .at, in: container, debugDescription: "Invalid capture timestamp")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(captureID, forKey: .captureID)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        try container.encode(formatter.string(from: at), forKey: .at)
    }

    private static func date(from string: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: string) ?? ISO8601DateFormatter().date(from: string)
    }
}

protocol UsageLedgerStore {
    func load(namespace: String) -> Data?
    @discardableResult func save(_ data: Data, namespace: String) -> Bool
    func remove(namespace: String)
}

final class KeychainUsageLedgerStore: UsageLedgerStore {
    private let service: String

    init(service: String = "com.mymomentsmaker.LivingScrollPDF.usage") {
        self.service = service
    }

    func load(namespace: String) -> Data? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: namespace,
                                    kSecReturnData as String: true,
                                    kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    @discardableResult
    func save(_ data: Data, namespace: String) -> Bool {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: namespace]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        return SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess
    }

    func remove(namespace: String) {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: namespace]
        SecItemDelete(query as CFDictionary)
    }
}

final class MemoryUsageLedgerStore: UsageLedgerStore {
    private var values: [String: Data] = [:]

    func load(namespace: String) -> Data? { values[namespace] }

    @discardableResult
    func save(_ data: Data, namespace: String) -> Bool {
        values[namespace] = data
        return true
    }

    func remove(namespace: String) { values.removeValue(forKey: namespace) }
}

private struct UsageLedgerState: Codable {
    var ownerID: String?
    var serverDay: String
    var used: Int
    var pending: [OfflineCaptureEvent]
    var lastSeenAt: Date?
}

final class LocalUsageLedger {
    static let dailyLimit = 5
    private let store: UsageLedgerStore
    private let namespace: String
    private(set) var ownerID: String?
    private(set) var serverDay: String
    private(set) var used: Int
    private(set) var pending: [OfflineCaptureEvent]
    private var lastSeenAt: Date?

    init(defaults: UserDefaults = .standard, namespace: String = "account.usage",
         store: UsageLedgerStore? = nil, now: Date = Date()) {
        self.store = store ?? KeychainUsageLedgerStore()
        self.namespace = namespace
        if let data = self.store.load(namespace: namespace), let state = try? JSONDecoder().decode(UsageLedgerState.self, from: data) {
            ownerID = state.ownerID
            serverDay = state.serverDay
            used = max(0, state.used)
            pending = state.pending
            lastSeenAt = state.lastSeenAt
        } else if let legacy = Self.legacyState(defaults: defaults, namespace: namespace) {
            ownerID = legacy.ownerID
            serverDay = legacy.serverDay
            used = max(0, legacy.used)
            pending = legacy.pending
            lastSeenAt = nil
            if persist() { Self.clearLegacy(defaults: defaults, namespace: namespace) }
        } else {
            ownerID = nil
            serverDay = ""
            used = 0
            pending = []
            lastSeenAt = nil
        }
        resetIfDayChanged(now: now)
    }

    var remaining: Int { max(0, Self.dailyLimit - used) }

    /// What the menu should show without writing the ledger. After Shanghai
    /// midnight the allowance is full again; a clock that moved backwards
    /// keeps the stored remainder.
    func freeCapturesRemaining(now: Date = Date()) -> Int {
        if let lastSeenAt, now < lastSeenAt { return remaining }
        let day = Self.serverDay(for: now)
        if serverDay.isEmpty || day <= serverDay { return remaining }
        return Self.dailyLimit
    }

    func canStartCapture(isMember: Bool, now: Date = Date()) -> Bool {
        resetIfDayChanged(now: now)
        return isMember || used < Self.dailyLimit
    }

    func recordSuccess(captureID: String, now: Date = Date()) {
        resetIfDayChanged(now: now)
        guard !pending.contains(where: { $0.captureID == captureID }) else { return }
        used += 1
        pending.append(OfflineCaptureEvent(captureID: captureID, at: now))
        persist()
    }

    func reconcile(serverDay: String, serverUsed: Int, acknowledgedCaptureIDs: Set<String> = []) {
        applyServer(serverDay: serverDay, serverUsed: serverUsed, acknowledgedCaptureIDs: acknowledgedCaptureIDs)
    }

    func bind(accountID: String, serverDay: String, serverUsed: Int) {
        let accountChanged = ownerID != accountID
        ownerID = accountID
        if accountChanged {
            pending.removeAll()
            self.serverDay = serverDay
            used = max(0, serverUsed)
            lastSeenAt = nil
        } else {
            applyServer(serverDay: serverDay, serverUsed: serverUsed, acknowledgedCaptureIDs: [])
            return
        }
        persist()
    }

    func clearPending() {
        pending.removeAll()
        persist()
    }

    func acknowledge(_ captureIDs: Set<String>) {
        guard !captureIDs.isEmpty else { return }
        pending.removeAll { captureIDs.contains($0.captureID) }
        persist()
    }

    private func resetIfDayChanged(now: Date) {
        let day = Self.serverDay(for: now)
        if let lastSeenAt, now < lastSeenAt { return }
        if serverDay.isEmpty {
            serverDay = day
        } else if day > serverDay {
            serverDay = day
            used = 0
        }
        if self.lastSeenAt == nil || now > self.lastSeenAt! {
            self.lastSeenAt = now
        }
        persist()
    }

    private func applyServer(serverDay: String, serverUsed: Int, acknowledgedCaptureIDs: Set<String>) {
        pending.removeAll { acknowledgedCaptureIDs.contains($0.captureID) }
        if self.serverDay.isEmpty || serverDay > self.serverDay {
            self.serverDay = serverDay
            used = max(0, serverUsed)
        } else {
            used = max(used, max(0, serverUsed))
        }
        persist()
    }

    @discardableResult
    private func persist() -> Bool {
        guard let data = try? JSONEncoder().encode(UsageLedgerState(ownerID: ownerID, serverDay: serverDay,
                                                                      used: used, pending: pending, lastSeenAt: lastSeenAt)) else {
            return false
        }
        return store.save(data, namespace: namespace)
    }

    private static func legacyState(defaults: UserDefaults, namespace: String) -> UsageLedgerState? {
        let dayKey = "\(namespace).day", usedKey = "\(namespace).used", pendingKey = "\(namespace).pending", ownerKey = "\(namespace).owner"
        guard defaults.object(forKey: dayKey) != nil || defaults.object(forKey: usedKey) != nil || defaults.object(forKey: pendingKey) != nil else {
            return nil
        }
        let pending: [OfflineCaptureEvent]
        if let data = defaults.data(forKey: pendingKey), let events = try? JSONDecoder().decode([OfflineCaptureEvent].self, from: data) {
            pending = events
        } else {
            pending = []
        }
        return UsageLedgerState(ownerID: defaults.string(forKey: ownerKey), serverDay: defaults.string(forKey: dayKey) ?? "",
                                used: defaults.integer(forKey: usedKey), pending: pending, lastSeenAt: nil)
    }

    private static func clearLegacy(defaults: UserDefaults, namespace: String) {
        for key in ["\(namespace).day", "\(namespace).used", "\(namespace).pending", "\(namespace).owner"] {
            defaults.removeObject(forKey: key)
        }
    }

    static func serverDay(for date: Date) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}

protocol PendingLogoutStore {
    func load() -> [String]
    @discardableResult func save(_ tokens: [String]) -> Bool
}

final class KeychainPendingLogoutStore: PendingLogoutStore {
    private let service: String
    private let account: String

    init(service: String = "com.mymomentsmaker.LivingScrollPDF", account: String = "pending-logouts") {
        self.service = service
        self.account = account
    }

    func load() -> [String] {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account,
                                    kSecReturnData as String: true,
                                    kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let tokens = try? JSONDecoder().decode([String].self, from: data) else { return [] }
        return tokens
    }

    @discardableResult
    func save(_ tokens: [String]) -> Bool {
        guard let data = try? JSONEncoder().encode(tokens) else { return false }
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: account]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        return SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess
    }
}

final class MemoryPendingLogoutStore: PendingLogoutStore {
    private(set) var tokens: [String] = []

    func load() -> [String] { tokens }

    @discardableResult
    func save(_ tokens: [String]) -> Bool {
        self.tokens = tokens
        return true
    }
}

enum CapturePermission { case allowed, needsLogin, dailyLimit }

@MainActor
final class AccountManager {
    static let shared = AccountManager()

    private let store: AccountSessionStore
    private let api: AccountAPI
    private let ledger: LocalUsageLedger
    private let defaults: UserDefaults
    private let logoutQueue: PendingLogoutStore
    private let clock: () -> Date
    private(set) var session: AccountSession?

    init(store: AccountSessionStore = KeychainSessionStore(), api: AccountAPI = AccountAPI(),
         ledger: LocalUsageLedger = LocalUsageLedger(), defaults: UserDefaults = .standard,
         logoutQueue: PendingLogoutStore = KeychainPendingLogoutStore(),
         clock: @escaping () -> Date = Date.init) {
        self.store = store
        self.api = api
        self.ledger = ledger
        self.defaults = defaults
        self.logoutQueue = logoutQueue
        self.clock = clock
    }

    var account: AccountSnapshot? { session?.account }

    func freeCapturesRemaining(now: Date? = nil) -> Int {
        ledger.freeCapturesRemaining(now: now ?? clock())
    }

    func load() {
        session = store.load()
        if let account = session?.account {
            Membership.updateMirror(account, defaults: defaults)
            ledger.bind(accountID: account.accountID, serverDay: account.serverDay, serverUsed: account.todayUsed)
        }
        else { Membership.clearMirror(defaults: defaults) }
    }

    func login(_ value: AccountSession) async {
        session = value
        store.save(value)
        Membership.updateMirror(value.account, defaults: defaults)
        ledger.bind(accountID: value.account.accountID, serverDay: value.account.serverDay, serverUsed: value.account.todayUsed)
        await flushPendingLogouts()
        await reconcilePending()
        notify()
    }

    func canStartCapture() async -> CapturePermission {
        guard self.session != nil else { return .needsLogin }
        do {
            try await refresh()
            guard let refreshed = self.session else { return .needsLogin }
            let now = clock()
            return Membership.isActiveMember(refreshed.account, now: now) || ledger.canStartCapture(isMember: false, now: now) ? .allowed : .dailyLimit
        } catch {
            if self.session == nil { return .needsLogin }
            let now = clock()
            return Membership.allowsSnapshot(self.session?.account, now: now) || ledger.canStartCapture(isMember: false, now: now) ? .allowed : .dailyLimit
        }
    }

    func refresh() async throws {
        guard let session else { throw AccountAPIError.unauthorized }
        let remote: AccountSnapshot
        do {
            remote = try await api.me(token: session.token)
        } catch AccountAPIError.unauthorized {
            clear()
            throw AccountAPIError.unauthorized
        }
        apply(remote)
        await reconcilePending()
        notify()
    }

    func recordSuccessfulCapture(_ captureID: String) async {
        guard let session else { return }
        let now = clock()
        if !Membership.isActiveMember(session.account, now: now) {
            ledger.recordSuccess(captureID: captureID, now: now)
        }
        do {
            let response = try await api.consume(token: session.token, captureID: captureID)
            apply(response.account, acknowledgedCaptureIDs: response.acknowledgedCaptureIDs)
            await reconcilePending()
        } catch AccountAPIError.unauthorized {
            clear()
        } catch AccountAPIError.dailyLimit {
            syncLocalUsage()
        } catch {
            syncLocalUsage()
        }
    }

    func requestCode(email: String) async throws { try await api.requestCode(email: email) }

    func verify(email: String, code: String) async throws {
        await login(try await api.verify(email: email, code: code))
    }

    func logout() async {
        if let token = session?.token {
            do {
                try await api.logout(token: token)
            } catch AccountAPIError.unauthorized {
                // The server has already invalidated this session.
            } catch {
                var tokens = logoutQueue.load()
                if !tokens.contains(token) { tokens.append(token) }
                _ = logoutQueue.save(tokens)
            }
        }
        clear()
    }

    func checkout(plan: String = "monthly") async throws -> CheckoutInfo {
        guard let token = session?.token else { throw AccountAPIError.unauthorized }
        return try await api.checkout(token: token, plan: plan)
    }

    func portal() async throws -> URL {
        guard let token = session?.token else { throw AccountAPIError.unauthorized }
        return try await api.portal(token: token)
    }

    func deleteAccount() async throws {
        guard let token = session?.token else { throw AccountAPIError.unauthorized }
        try await api.deleteAccount(token: token)
        clear()
    }

    private func reconcilePending() async {
        guard let session, !ledger.pending.isEmpty else { return }
        do {
            let response = try await api.reconcile(token: session.token, events: ledger.pending)
            apply(response.account, acknowledgedCaptureIDs: response.acknowledgedCaptureIDs)
        } catch { }
    }

    private func apply(_ remote: AccountSnapshot, acknowledgedCaptureIDs: Set<String> = []) {
        guard let session else { return }
        ledger.reconcile(serverDay: remote.serverDay, serverUsed: remote.todayUsed,
                         acknowledgedCaptureIDs: acknowledgedCaptureIDs)
        let used = remote.isMember ? remote.todayUsed : max(remote.todayUsed, ledger.used)
        let serverDay = max(remote.serverDay, ledger.serverDay)
        let limit = remote.todayLimit
        let remaining = remote.isMember ? remote.todayRemaining : max(0, (limit ?? LocalUsageLedger.dailyLimit) - used)
        let merged = AccountSnapshot(accountID: remote.accountID, email: remote.email, plan: remote.plan,
                                     memberUntil: remote.memberUntil, membershipVerifiedAt: remote.membershipVerifiedAt,
                                     todayUsed: used, todayLimit: limit, todayRemaining: remaining, serverDay: serverDay,
                                     platforms: remote.platforms)
        let updated = AccountSession(token: session.token, expiresAt: session.expiresAt, account: merged)
        self.session = updated
        store.save(updated)
        Membership.updateMirror(merged, defaults: defaults)
        notify()
    }

    private func syncLocalUsage() {
        guard let session, !Membership.isActiveMember(session.account) else {
            notify()
            return
        }
        let limit = session.account.todayLimit ?? LocalUsageLedger.dailyLimit
        let used = max(0, ledger.used)
        let updatedAccount = AccountSnapshot(accountID: session.account.accountID, email: session.account.email,
                                             plan: session.account.plan, memberUntil: session.account.memberUntil,
                                             membershipVerifiedAt: session.account.membershipVerifiedAt,
                                             todayUsed: used, todayLimit: limit,
                                             todayRemaining: max(0, limit - used), serverDay: ledger.serverDay,
                                             platforms: session.account.platforms)
        let updated = AccountSession(token: session.token, expiresAt: session.expiresAt, account: updatedAccount)
        self.session = updated
        store.save(updated)
        Membership.updateMirror(updatedAccount, defaults: defaults)
        notify()
    }

    private func flushPendingLogouts() async {
        let pending = logoutQueue.load()
        guard !pending.isEmpty else { return }
        var remaining: [String] = []
        for token in pending {
            do {
                try await api.logout(token: token)
            } catch AccountAPIError.unauthorized {
                continue
            } catch {
                remaining.append(token)
            }
        }
        _ = logoutQueue.save(remaining)
    }

    private func clear() {
        session = nil
        store.remove()
        Membership.clearMirror(defaults: defaults)
        notify()
    }

    private func notify() {
        NotificationCenter.default.post(name: .accountStateDidChange, object: self)
    }
}

extension Notification.Name {
    static let accountStateDidChange = Notification.Name("LivingScrollPDF.accountStateDidChange")
    static let accountUpgradeRequested = Notification.Name("LivingScrollPDF.accountUpgradeRequested")
}
