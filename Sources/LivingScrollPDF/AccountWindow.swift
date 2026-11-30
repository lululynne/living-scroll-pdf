import AppKit

@MainActor
final class AccountWindow: NSWindowController {
    var onAuthenticated: (() -> Void)?

    private let manager: AccountManager
    private let email = NSTextField()
    private let code = NSTextField()
    private let requestButton = NSButton()
    private let verifyButton = NSButton()
    private let status = NSTextField(wrappingLabelWithString: "")
    private let desktopStatus = NSTextField(labelWithString: "")
    private let phoneStatus = NSTextField(labelWithString: "")
    private let stack = NSStackView()

    init(manager: AccountManager? = nil) {
        self.manager = manager ?? .shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 410, height: 320),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        super.init(window: window)
        window.isReleasedWhenClosed = false
        window.center()
        build()
    }

    required init?(coder: NSCoder) { nil }

    func present() {
        applyLanguage()
        if let account = manager.account {
            let lines = AccountStatusCopy.lines(for: account)
            desktopStatus.stringValue = lines.desktop
            phoneStatus.stringValue = lines.ios
            desktopStatus.isHidden = false
            phoneStatus.isHidden = false
        } else {
            desktopStatus.isHidden = true
            phoneStatus.isHidden = true
        }
        showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        window?.makeFirstResponder(email)
    }

    private func build() {
        guard let content = window?.contentView else { return }
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 24, bottom: 20, right: 24)
        email.translatesAutoresizingMaskIntoConstraints = false
        email.widthAnchor.constraint(equalToConstant: 280).isActive = true
        email.target = self
        email.action = #selector(requestCode)
        code.translatesAutoresizingMaskIntoConstraints = false
        code.widthAnchor.constraint(equalToConstant: 160).isActive = true
        code.isHidden = true
        requestButton.bezelStyle = .rounded
        requestButton.target = self
        requestButton.action = #selector(requestCode)
        verifyButton.bezelStyle = .rounded
        verifyButton.target = self
        verifyButton.action = #selector(verifyCode)
        verifyButton.isHidden = true
        status.textColor = .secondaryLabelColor
        status.maximumNumberOfLines = 3
        status.isHidden = true
        desktopStatus.textColor = .labelColor
        phoneStatus.textColor = .labelColor
        desktopStatus.isHidden = true
        phoneStatus.isHidden = true
        let emailRow = NSStackView(views: [email, requestButton])
        emailRow.orientation = .horizontal
        emailRow.spacing = 8
        let codeRow = NSStackView(views: [code, verifyButton])
        codeRow.orientation = .horizontal
        codeRow.spacing = 8
        for view in [desktopStatus, phoneStatus, emailRow, codeRow, status] { stack.addArrangedSubview(view) }
        content.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
        applyLanguage()
    }

    private func applyLanguage() {
        window?.title = L("登录卷轴PDF", "Sign in to Living Scroll PDF")
        email.placeholderString = L("邮箱", "Email")
        email.setAccessibilityLabel(L("邮箱", "Email"))
        code.placeholderString = L("6 位验证码", "6-digit code")
        code.setAccessibilityLabel(L("验证码", "Verification code"))
        requestButton.title = L("获取验证码", "Send Code")
        verifyButton.title = L("登录", "Sign In")
    }

    @objc private func requestCode() {
        let value = email.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.contains("@") else {
            show(L("请输入邮箱。", "Enter your email."))
            return
        }
        requestButton.isEnabled = false
        show(L("正在发送验证码…", "Sending a verification code…"))
        Task { @MainActor in
            defer { requestButton.isEnabled = true }
            do {
                try await manager.requestCode(email: value)
                code.isHidden = false
                verifyButton.isHidden = false
                show(L("验证码已发到邮箱，10 分钟内有效。", "The code is on its way and is valid for 10 minutes."))
                window?.makeFirstResponder(code)
            } catch { show(error.localizedDescription) }
        }
    }

    @objc private func verifyCode() {
        let value = email.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let entered = code.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard entered.count == 6 else {
            show(L("请输入 6 位验证码。", "Enter the 6-digit code."))
            return
        }
        verifyButton.isEnabled = false
        show(L("正在登录…", "Signing in…"))
        Task { @MainActor in
            defer { verifyButton.isEnabled = true }
            do {
                try await manager.verify(email: value, code: entered)
                close()
                onAuthenticated?()
            } catch { show(error.localizedDescription) }
        }
    }

    private func show(_ message: String) {
        status.stringValue = message
        status.isHidden = false
    }
}
