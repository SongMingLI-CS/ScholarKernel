import { PrismaAdapter } from "@auth/prisma-adapter"
import NextAuth, { type NextAuthConfig } from "next-auth"
import Credentials from "next-auth/providers/credentials"
import GitHub from "next-auth/providers/github"
import Google from "next-auth/providers/google"
import { appPath } from "@/lib/app-path"
import { resolveSafeCallbackPath } from "@/lib/api-fetch"
import { authMode, loginProviders } from "@/lib/auth/config"
import { authorizeCredentials, createOAuthUser } from "@/lib/auth/credentials"
import { prisma } from "@/lib/prisma"

const providers: NextAuthConfig["providers"] = [
  Credentials({
    credentials: {
      email: { label: "Email", type: "email" },
      password: { label: "Password", type: "password" },
    },
    authorize: authorizeCredentials,
  }),
]

for (const provider of loginProviders()) {
  if (provider === "github") {
    providers.push(GitHub({ clientId: process.env.GITHUB_ID!.trim(), clientSecret: process.env.GITHUB_SECRET!.trim() }))
  } else if (provider === "google") {
    providers.push(Google({ clientId: process.env.GOOGLE_ID!.trim(), clientSecret: process.env.GOOGLE_SECRET!.trim() }))
  } else {
    // Enterprises using SAML can expose their IdP through an OIDC federation broker.
    providers.push({
      id: "oidc", name: "Enterprise SSO", type: "oidc", issuer: process.env.OIDC_ISSUER!.trim(),
      clientId: process.env.OIDC_CLIENT_ID!.trim(), clientSecret: process.env.OIDC_CLIENT_SECRET!.trim(),
      checks: ["pkce", "state", "nonce"],
    })
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  adapter: { ...PrismaAdapter(prisma), createUser: createOAuthUser },
  basePath: appPath("/api/auth"),
  secret: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SESSION_SECRET ?? process.env.ENCRYPTION_SECRET,
  session: { strategy: "jwt" },
  pages: { signIn: appPath("/login") },
  providers,
  callbacks: {
    async jwt({ token, user }) {
      if (user?.id) {
        token.sub = user.id
        token.authMode = authMode()
      } else {
        if (!token.sub || (token.authMode && token.authMode !== authMode())) return null
        // Reject all outstanding JWTs after erasure, including on other devices.
        if (!await prisma.user.findUnique({ where: { id: token.sub }, select: { id: true } })) return null
      }
      return token
    },
    session({ session, token }) {
      if (session.user && token.sub) session.user.id = token.sub
      return session
    },
    redirect({ url, baseUrl }) {
      return new URL(appPath(resolveSafeCallbackPath(url, baseUrl)), baseUrl).href
    },
  },
  logger: {
    error(error) {
      if (error.name !== "CredentialsSignin") console.error("[auth]", error.name)
    },
  },
  trustHost: true,
})
