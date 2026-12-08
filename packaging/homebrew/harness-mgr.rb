class HarnessMgr < Formula
  desc "TUI and CLI to diagnose, update, and manage AI coding tools"
  homepage "https://github.com/ookla-ariel-ride/harness-mgr"
  url "https://github.com/ookla-ariel-ride/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz"
  sha256 "22ea27143e72be1458311c97967468e12b590eb6c84f4b02849bff57f739eedc"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
    man_page = "#{libexec}/lib/node_modules/harness-mgr/man/hm.1"
    man1.install man_page if File.exist?(man_page)
  end

  test do
    assert_match "hm v#{version}", shell_output("#{bin}/hm --version")
  end
end
