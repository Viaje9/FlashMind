import SwiftUI

struct LoginPage<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 12) {
                    BoltStack().frame(width: 78, height: 88)
                    Text("FlashMind").font(.system(size: 38, weight: .bold, design: .rounded))
                    Text("從上次停下的地方，繼續練習。").foregroundStyle(.secondary)
                }.padding(.vertical, 12)
                content()
            }
            .frame(maxWidth: 440, alignment: .leading)
            .padding(26)
            .frame(maxWidth: .infinity)
        }
        .background(LinearGradient(colors: [.ocean.opacity(0.12), .surface, .surface],
                                   startPoint: .topLeading, endPoint: .bottomTrailing).ignoresSafeArea())
    }
}

struct SignInForm<Credentials: View, Options: View>: View {
    @Binding var remember: Bool
    let busy: Bool
    let ready: Bool
    let submit: () -> Void
    @ViewBuilder var credentials: () -> Credentials
    @ViewBuilder var options: () -> Options

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            credentials()
            Toggle("在此裝置保持登入", isOn: $remember).font(.subheadline)
            Button(action: submit) {
                if busy { ProgressView().tint(.white) }
                else { Text("登入") }
            }
            .buttonStyle(PrimaryAction())
            .disabled(!ready)
            .accessibilityIdentifier("login-submit")
            options()
        }
        .disabled(busy)
    }
}
