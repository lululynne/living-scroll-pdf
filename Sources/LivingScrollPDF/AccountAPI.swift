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

    func consume(token: String, captureID: String) async throws -> AccountSnapshot {
        let response: UsageResponse
        do {
            response = try await send(path: "/usage/consume", method: "POST", body: ["capture_id": captureID], token: token, response: UsageResponse.self)
        } catch AccountAPIError.requestFailed(let message) where message == "daily_limit_reached" {
            throw AccountAPIError.dailyLimit
        }
        return response.account
    }

    func reconcile(token: String, events: [OfflineCaptureEvent]) async throws -> AccountSnapshot {
        let data = try JSONEncoder().encode(ReconcileRequest(events: events))
        let response: UsageResponse = try await send(path: "/usage/reconcile", method: "POST", body: data, token: token, response: UsageResponse.self)
        return response.account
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

private struct UsageResponse: Decodable {
    let account: AccountSnapshot
    enum CodingKeys: String, CodingKey { case me }
    init(from decoder: Decoder) throws {
        account = try decoder.container(keyedBy: CodingKeys.self).decode(AccountSnapshot.self, forKey: .me)
    }
}

private struct ReconcileRequest: Encodable { let events: [OfflineCaptureEvent] }

private struct PortalResponse: Decodable { let url: URL }

extension AccountSnapshot {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        accountID = try c.decode(String.self, forKey: .accountID)
        email = try c.decode(String.self, forKey: .email)
        plan = try c.decode(String.self, forKey: .plan)
        memberUntil = Self.date(from: try c.decodeIfPresent(String.self, forKey: .memberUntil))
        if let timestamp = try c.decodeIfPresent(Double.self, forKey: .membershipVerifiedAt) {
            membershipVerifiedAt = Date(timeIntervalSince1970: timestamp)
        } else { membershipVerifiedAt = nil }
        todayUsed = try c.decodeIfPresent(Int.self, forKey: .todayUsed) ?? 0
        todayLimit = try c.decodeIfPresent(Int.self, forKey: .todayLimit)
        todayRemaining = try c.decodeIfPresent(Int.self, forKey: .todayRemaining)
        serverDay = try c.decodeIfPresent(String.self, forKey: .serverDay) ?? ""
    }

    private static func date(from string: String?) -> Date? {
        guard let string else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: string) ?? ISO8601DateFormatter().date(from: string)
    }

}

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
}

final class LocalUsageLedger {
    static let dailyLimit = 5
    private let defaults: UserDefaults
    private let dayKey: String
    private let usedKey: String
    private let pendingKey: String
    private let ownerKey: String
    private(set) var ownerID: String?
    private(set) var serverDay: String
    private(set) var used: Int
    private(set) var pending: [OfflineCaptureEvent]

    init(defaults: UserDefaults = .standard, namespace: String = "account.usage") {
        self.defaults = defaults
        dayKey = "\(namespace).day"
        usedKey = "\(namespace).used"
        pendingKey = "\(namespace).pending"
        ownerKey = "\(namespace).owner"
        ownerID = defaults.string(forKey: ownerKey)
        serverDay = defaults.string(forKey: dayKey) ?? ""
        used = defaults.integer(forKey: usedKey)
        if let data = defaults.data(forKey: pendingKey), let events = try? JSONDecoder().decode([OfflineCaptureEvent].self, from: data) {
            pending = events
        } else { pending = [] }
        resetIfDayChanged(now: Date())
    }

    var remaining: Int { max(0, Self.dailyLimit - used) }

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

    func reconcile(serverDay: String, serverUsed: Int) {
        self.serverDay = serverDay
        used = max(0, min(Self.dailyLimit, serverUsed))
        pending.removeAll()
        persist()
    }

    func bind(accountID: String, serverDay: String, serverUsed: Int) {
        let accountChanged = ownerID != accountID
        let dayChanged = self.serverDay != serverDay
        ownerID = accountID
        self.serverDay = serverDay
        if accountChanged {
            pending.removeAll()
            used = max(0, min(Self.dailyLimit, serverUsed))
        } else if pending.isEmpty {
            used = max(0, min(Self.dailyLimit, serverUsed))
        } else if dayChanged {
            used = 0
        }
        persist()
    }

    func clearPending() {
        pending.removeAll()
        persist()
    }

    private func resetIfDayChanged(now: Date) {
        let day = Self.serverDay(for: now)
        guard serverDay != day else { return }
        serverDay = day
        used = 0
        persist()
    }

    private func persist() {
        defaults.set(serverDay, forKey: dayKey)
        defaults.set(used, forKey: usedKey)
        if let ownerID { defaults.set(ownerID, forKey: ownerKey) }
        else { defaults.removeObject(forKey: ownerKey) }
        if let data = try? JSONEncoder().encode(pending) { defaults.set(data, forKey: pendingKey) }
        else { defaults.removeObject(forKey: pendingKey) }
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

enum CapturePermission { case allowed, needsLogin, dailyLimit }

@MainActor
final class AccountManager {
    static let shared = AccountManager()

    private let store: AccountSessionStore
    private let api: AccountAPI
    private let ledger: LocalUsageLedger
    private let defaults: UserDefaults
    private(set) var session: AccountSession?

    init(store: AccountSessionStore = KeychainSessionStore(), api: AccountAPI = AccountAPI(),
         ledger: LocalUsageLedger = LocalUsageLedger(), defaults: UserDefaults = .standard) {
        self.store = store
        self.api = api
        self.ledger = ledger
        self.defaults = defaults
    }

    var account: AccountSnapshot? { session?.account }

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
        await reconcilePending()
        notify()
    }

    func canStartCapture() async -> CapturePermission {
        guard let session else { return .needsLogin }
        if Membership.allowsSnapshot(session.account) { return .allowed }
        if ledger.canStartCapture(isMember: false) { return .allowed }
        do {
            try await refresh()
            guard let refreshed = self.session else { return .needsLogin }
            return Membership.allowsSnapshot(refreshed.account) || ledger.canStartCapture(isMember: false) ? .allowed : .dailyLimit
        } catch {
            if self.session == nil { return .needsLogin }
            return ledger.canStartCapture(isMember: false) ? .allowed : .dailyLimit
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
        let updated = remote
        self.session = AccountSession(token: session.token, expiresAt: session.expiresAt, account: updated)
        store.save(self.session!)
        Membership.updateMirror(updated, defaults: defaults)
        if ledger.pending.isEmpty {
            ledger.reconcile(serverDay: updated.serverDay, serverUsed: updated.todayUsed)
        } else {
            await reconcilePending()
            if ledger.pending.isEmpty {
                notify()
                return
            }
        }
        notify()
    }

    func recordSuccessfulCapture(_ captureID: String) async {
        guard let session else { return }
        let member = Membership.allowsSnapshot(session.account)
        if !member { ledger.recordSuccess(captureID: captureID) }
        do {
            let remote = try await api.consume(token: session.token, captureID: captureID)
            apply(remote)
            await reconcilePending()
        } catch AccountAPIError.unauthorized {
            clear()
        } catch AccountAPIError.dailyLimit {
            try? await refresh()
        } catch {
            syncLocalUsage()
        }
    }

    func requestCode(email: String) async throws { try await api.requestCode(email: email) }

    func verify(email: String, code: String) async throws {
        await login(try await api.verify(email: email, code: code))
    }

    func logout() async {
        if let token = session?.token { try? await api.logout(token: token) }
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
            let remote = try await api.reconcile(token: session.token, events: ledger.pending)
            apply(remote)
            ledger.clearPending()
        } catch { }
    }

    private func apply(_ remote: AccountSnapshot) {
        guard let session else { return }
        let updated = AccountSession(token: session.token, expiresAt: session.expiresAt, account: remote)
        self.session = updated
        store.save(updated)
        Membership.updateMirror(remote, defaults: defaults)
        ledger.reconcile(serverDay: remote.serverDay, serverUsed: remote.todayUsed)
        notify()
    }

    private func syncLocalUsage() {
        guard let session, !session.account.isMember else {
            notify()
            return
        }
        let limit = session.account.todayLimit ?? LocalUsageLedger.dailyLimit
        let used = min(LocalUsageLedger.dailyLimit, max(0, ledger.used))
        let updatedAccount = AccountSnapshot(accountID: session.account.accountID, email: session.account.email,
                                             plan: session.account.plan, memberUntil: session.account.memberUntil,
                                             membershipVerifiedAt: session.account.membershipVerifiedAt,
                                             todayUsed: used, todayLimit: limit,
                                             todayRemaining: max(0, limit - used), serverDay: ledger.serverDay)
        let updated = AccountSession(token: session.token, expiresAt: session.expiresAt, account: updatedAccount)
        self.session = updated
        store.save(updated)
        Membership.updateMirror(updatedAccount, defaults: defaults)
        notify()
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
