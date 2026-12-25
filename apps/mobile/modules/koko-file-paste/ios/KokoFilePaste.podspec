Pod::Spec.new do |s|
  s.name           = 'KokoFilePaste'
  s.version        = '1.0.0'
  s.summary        = 'Paste copied files into the Koko mobile composer'
  s.description    = 'Intercepts a file paste in the focused composer and hands the copied files to JavaScript as attachments.'
  s.license        = 'MIT'
  s.author         = 'Koko'
  s.homepage       = 'https://github.com/efrizalde/koko'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/efrizalde/koko.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
